const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const { queryOne, queryAll, query, transaction } = require('../db/database');
const auth = require('../middleware/auth');
const { deriveKey, verifyVaultPassword } = require('../lib/vault');
const { deleteFile, getDownloadUrl } = require('../lib/r2');
const { sendEmail } = require('../lib/sendEmail');
const { accountDeletionConfirmEmail, executorDesignatedEmail } = require('../lib/emailTemplates');
const { generateAccessLink } = require('../lib/inactivityTimer');
const { stripe } = require('../lib/stripe');
const { blockViewAs } = require('../lib/viewAsGuard');
const checkPlanLock = require('../middleware/planLock');
const { getUserPlan } = require('../lib/subscription');
// The Legacy Contact cap check lives next to the rest of the trusted contacts
// cap logic and is reused from here, not copied: the Profile page's spouse
// checkbox moves the same role, so a second copy of the limit, the
// is_executor filter or the wording would be free to drift out of step with
// the route that is meant to be authoritative.
const { demotionCapRefusal } = require('./trustedContacts');

const CLIENT_URL  = process.env.CLIENT_URL  || 'http://localhost:5173';

// Account-level changes (password, profile fields, account deletion) are out of
// scope for view-as, which only grants access to the plan's sections. GET /me is
// still allowed since it's used for read-only profile display.
//
// REV-01 (2026-08-26 review): this used to decode the token from
// req.headers.authorization only, which never applied to a web view-as
// session - see lib/viewAsGuard.js for the full explanation.
router.use((req, res, next) => {
  if (req.method === 'GET') return next();
  return blockViewAs('Account changes are not available in view-as mode.')(req, res, next);
});

// REV-19 (2026-08-26 review): a deceased user's plan is locked from edits
// (middleware/planLock.js), but this file never checked it. Applied
// router-wide, which locks every mutating route here and leaves every GET
// (/me, /me/timer, /me/org-consent, /me/org-branding) readable:
//
//   PUT  /me                        profile and Emergency Contact fields, all
//                                   plan data an executor is meant to read
//                                   exactly as the owner left it
//   POST /me/change-password        account credentials
//   PUT/DELETE /me/security-question  an account-recovery signal, the classic
//                                   thing to quietly plant for a later takeover
//   PUT  /me/org-consent/revoke-*   org access state, and the only party who
//                                   could still call it is not the owner
//   PUT  /me/timer                  inactivity settings, moot once deceased
//   POST/DELETE /me/songs, /me/bucket-list   plan content
//   POST /me/device-token           writes users.expo_push_token
//   DELETE /me                      see below
//
// DELETE /me is the deliberate judgment call. Locking it is the whole point of
// the lock rather than an overreach: it is the most destructive edit possible,
// it would wipe the exact estate data the trusted contacts and executor are
// being kept alive to read, and after death nobody legitimately holds the
// owner's credentials. A wrongly-flagged living user is not stranded - an
// admin can revert the flag (POST /api/admin/users/:id/revert-deceased), and
// that same user is already blocked from editing every section today.
router.use(checkPlanLock);

router.get('/me', auth, async (req, res) => {
  const user = await queryOne(`
    SELECT id, name, email, date_of_birth, about_me, legacy_message,
           life_story, remembered_for, country_code,
           emergency_contact_name, emergency_contact_phone, emergency_contact_email,
           emergency_contact_relationship, emergency_contact_notes,
           marital_status, spouse_name, spouse_phone, spouse_email, spouse_is_executor,
           songs_enabled, bucket_list_enabled, is_admin, created_at,
           security_question, email_verified
    FROM users WHERE id = $1
  `, [req.user.id]);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const songs       = await queryAll('SELECT * FROM favourite_songs WHERE user_id = $1 ORDER BY added_at', [user.id]);
  const bucket_list = await queryAll('SELECT * FROM bucket_list_items WHERE user_id = $1 ORDER BY added_at', [user.id]);

  // security_question text is fine to return (it's not sensitive); the answer
  // hash is never selected above in the first place, let alone returned.
  res.json({ ...user, has_security_question: !!user.security_question, songs, bucket_list });
});

// Thrown by syncSpouseExecutor when the save would push the account over its
// trusted contacts allowance. Tagged rather than typed so the route can tell
// it apart from a real failure, and thrown rather than returned so it aborts
// the whole transaction: the profile row must not be left saying the spouse is
// (or is not) the Legacy Contact when the trusted_contacts rows were not
// changed to match. See the route's catch for why refusing the whole save is
// the chosen behaviour.
function capRefusalError(message) {
  const err = new Error(message);
  err.legacyContactCapReached = true;
  return err;
}

// OPS-15: keeps the Profile page's "designate my spouse as executor" checkbox
// in sync with a trusted_contacts row, without duplicating the executor logic
// already in trustedContacts.js. Runs after the users row is saved, using the
// values just written, on the same transaction client so the two cannot
// disagree. Only ever touches the one row flagged linked_to_profile_spouse for
// this user, so it never collides with contacts the owner added by hand on the
// Trusted Contacts page (even one that happens to also be named after their
// spouse).
//
// The caller must already hold the owner row lock. Every path below that turns
// an exempt Legacy Contact row into an ordinary contact is a cap-relevant
// addition to the capped list, and the Legacy Contact exemption is only safe
// while all of them are guarded: this checkbox can both demote (untick) and
// displace (tick, while someone else holds the role), and when neither was
// checked the two together were an unbounded free-slot generator. Untick to
// demote the exempt spouse into an ordinary contact, designate a fresh exempt
// Legacy Contact (allowed, since none exists), re-tick to launder that one
// into an ordinary contact as well, and repeat: one extra ordinary contact per
// cycle, for ever. Hence demotionCapRefusal below, shared with
// routes/trustedContacts.js rather than reimplemented.
async function syncSpouseExecutor(client, userId, { marital_status, spouse_name, spouse_email, spouse_phone, spouse_is_executor }, plan) {
  const eligible = ['Married', 'Common-law / Domestic Partner'].includes(marital_status)
    && !!spouse_name && !!spouse_is_executor;

  const linked = (await client.query(
    'SELECT * FROM trusted_contacts WHERE user_id = $1 AND linked_to_profile_spouse = true',
    [userId]
  )).rows[0] ?? null;

  if (!eligible) {
    // Box unchecked, or the spouse fields no longer apply (e.g. marital
    // status changed). Leave the contact record itself alone, an owner may
    // still want their spouse listed as a contact, just not as executor.
    if (linked && linked.is_executor) {
      // The spouse keeps their row and rejoins the ordinary list, so this is
      // an addition to the capped list and is refused when it is full. Not
      // deleting the row instead: the row is the person, and silently removing
      // a trusted contact to make room for a limit would destroy data the
      // owner entered.
      const refusal = await demotionCapRefusal(client, userId, plan, 'your spouse');
      if (refusal) throw capRefusalError(refusal);
      await client.query('UPDATE trusted_contacts SET is_executor = 0 WHERE id = $1', [linked.id]);
    }
    return null;
  }

  if (linked) {
    const wasExecutor = !!linked.is_executor;
    // No cap check on this path, deliberately. The blanket clear demotes
    // whatever other row holds the role, but the linked spouse row takes the
    // role in the same breath, so the capped list is net unchanged:
    // trusted_contacts_one_executor (a partial unique index on user_id WHERE
    // is_executor = 1, see db/database.js) means at most one row holds it, so
    // a row being demoted here implies the spouse row was an ordinary contact
    // and is now leaving that list. Checking here would refuse a swap that
    // does not grow the list at all.
    await client.query('UPDATE trusted_contacts SET is_executor = 0 WHERE user_id = $1', [userId]);
    await client.query(
      `UPDATE trusted_contacts SET name = $1, relationship = $2, email = $3, phone = $4, is_executor = 1 WHERE id = $5`,
      [spouse_name, 'Spouse', spouse_email || null, spouse_phone || null, linked.id]
    );
    // Only report back (and email) if this save is what newly turned the
    // flag on, resaving an already-executor spouse shouldn't re-notify them.
    return wasExecutor ? null : { id: linked.id, name: spouse_name, email: spouse_email || null };
  }

  // No linked contact yet, so this save creates one. The cap no longer refuses
  // the creation itself and no longer skips the sync (2026-10-04): the Legacy
  // Contact is a separate, free allowance and never consumes a trusted contact
  // slot, so the row this creates is exempt from the cap in exactly the way
  // the one created by routes/trustedContacts.js is. The row is created with
  // is_executor = 1 from the outset, so it is never counted as an ordinary
  // contact even for an instant.
  //
  // What the cap does still refuse here is the side effect: the row this
  // creates is exempt, and it was never an ordinary contact, so
  // nothing leaves the capped list to offset the row the blanket clear below
  // demotes. That demotion therefore grows the capped list by one and is
  // refused when it is full. Without this, deleting the linked spouse row and
  // re-ticking the box reopens the same unbounded cycle the untick path above
  // closes, just one route further along.
  const held = await client.query(
    'SELECT id FROM trusted_contacts WHERE user_id = $1 AND is_executor = 1', [userId]
  );
  if (held.rowCount > 0) {
    const refusal = await demotionCapRefusal(client, userId, plan, 'the person who holds it now');
    if (refusal) throw capRefusalError(refusal);
  }

  // The position is the lowest free one, searched without an upper bound. It
  // used to be searched only up to the plan limit, which was unreachable while
  // the cap check above stood but would now hand the INSERT an undefined
  // sequence on a full account and write a NULL position.
  const taken = new Set(
    (await client.query('SELECT sequence FROM trusted_contacts WHERE user_id = $1', [userId])).rows.map(r => r.sequence)
  );
  let sequence = 1;
  while (taken.has(sequence)) sequence += 1;

  await client.query('UPDATE trusted_contacts SET is_executor = 0 WHERE user_id = $1', [userId]);
  const inserted = await client.query(`
    INSERT INTO trusted_contacts
      (user_id, sequence, name, relationship, email, phone, is_executor, linked_to_profile_spouse)
    VALUES ($1, $2, $3, 'Spouse', $4, $5, 1, true)
    RETURNING id
  `, [userId, sequence, spouse_name, spouse_email || null, spouse_phone || null]);

  return { id: inserted.rows[0].id, name: spouse_name, email: spouse_email || null };
}

router.put('/me', auth, async (req, res) => {
  const { name, email, date_of_birth, about_me, legacy_message,
          life_story, remembered_for,
          emergency_contact_name, emergency_contact_phone, emergency_contact_email,
          emergency_contact_relationship, emergency_contact_notes,
          marital_status, spouse_name, spouse_phone, spouse_email, spouse_is_executor } = req.body;
  try {
    // REV-02 (2026-08-26 review): this used to write every field as
    // `req.body.field || null`, which silently blanked out every field the
    // caller's page doesn't own. ProfilePage.jsx, EmergencyContactPage.jsx,
    // HowToBeRememberedPage.jsx (and mobile) each PUT disjoint subsets of these
    // fields, so saving one page destroyed the others. Fixed to patch-style:
    // fetch the current row first, then merge each field as
    // `req.body.field ?? existing.field` - only an explicit `null`/omitted
    // field falls back to what's already there, same merge convention already
    // used by every list-section PUT route in sections.js (e.g.
    // /people-to-notify/:id, /lifes-wishes/:id).
    // The plan is read before the transaction opens: it is not part of the
    // contended state, and getUserPlan runs on the pool rather than this
    // client.
    const plan = await getUserPlan(req.user.id);

    // One transaction for the users row and the trusted_contacts row the
    // spouse checkbox owns, holding the owner row lock throughout. Both are
    // needed for the cap:
    //   - the lock makes the count syncSpouseExecutor checks authoritative, so
    //     two concurrent saves cannot both see room for the same slot (the
    //     same discipline as the add route in routes/trustedContacts.js)
    //   - one transaction means a refusal rolls the profile write back too,
    //     instead of leaving users.spouse_is_executor claiming something the
    //     contact rows do not reflect
    const result = await transaction(async (client) => {
      await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [req.user.id]);

      const existing = (await client.query(`
        SELECT name, email, date_of_birth, about_me, legacy_message, life_story, remembered_for,
               emergency_contact_name, emergency_contact_phone, emergency_contact_email,
               emergency_contact_relationship, emergency_contact_notes,
               marital_status, spouse_name, spouse_phone, spouse_email, spouse_is_executor
        FROM users WHERE id = $1
      `, [req.user.id])).rows[0] ?? null;
      if (!existing) return { notFound: true };

      const merged = {
        name:                           name ?? existing.name,
        email:                          email ?? existing.email,
        date_of_birth:                  date_of_birth ?? existing.date_of_birth,
        about_me:                       about_me ?? existing.about_me,
        legacy_message:                 legacy_message ?? existing.legacy_message,
        life_story:                     life_story ?? existing.life_story,
        remembered_for:                 remembered_for ?? existing.remembered_for,
        emergency_contact_name:         emergency_contact_name ?? existing.emergency_contact_name,
        emergency_contact_phone:        emergency_contact_phone ?? existing.emergency_contact_phone,
        emergency_contact_email:        emergency_contact_email ?? existing.emergency_contact_email,
        emergency_contact_relationship: emergency_contact_relationship ?? existing.emergency_contact_relationship,
        emergency_contact_notes:        emergency_contact_notes ?? existing.emergency_contact_notes,
        marital_status:                 marital_status ?? existing.marital_status,
        spouse_name:                    spouse_name ?? existing.spouse_name,
        spouse_phone:                   spouse_phone ?? existing.spouse_phone,
        spouse_email:                   spouse_email ?? existing.spouse_email,
        // An absent spouse_is_executor (a page that doesn't send it at all,
        // e.g. EmergencyContactPage.jsx) must never clear an existing executor
        // designation - only an explicitly-present value in the request acts.
        spouse_is_executor: spouse_is_executor !== undefined ? !!spouse_is_executor : existing.spouse_is_executor,
      };

      await client.query(`
        UPDATE users SET name=$1, email=$2, date_of_birth=$3, about_me=$4, legacy_message=$5,
          life_story=$6, remembered_for=$7,
          emergency_contact_name=$8, emergency_contact_phone=$9, emergency_contact_email=$10,
          marital_status=$11, spouse_name=$12, spouse_phone=$13, spouse_email=$14,
          spouse_is_executor=$15, emergency_contact_relationship=$16, emergency_contact_notes=$17
        WHERE id=$18
      `, [
        merged.name, merged.email, merged.date_of_birth, merged.about_me, merged.legacy_message,
        merged.life_story, merged.remembered_for,
        merged.emergency_contact_name, merged.emergency_contact_phone, merged.emergency_contact_email,
        merged.marital_status, merged.spouse_name, merged.spouse_phone, merged.spouse_email,
        merged.spouse_is_executor, merged.emergency_contact_relationship, merged.emergency_contact_notes,
        req.user.id,
      ]);

      // Pass the merged (effective, post-save) values, not the raw request
      // body, so a partial save that omits the spouse fields entirely evaluates
      // eligibility against what's actually now in the users row - not against
      // undefined, which would otherwise read as "not eligible" and wrongly
      // clear an existing executor designation (REV-02).
      //
      // This can throw capRefusalError, which rolls the UPDATE above back with
      // it. That is the point: the checkbox and the Legacy Contact row either
      // move together or neither moves.
      const syncResult = await syncSpouseExecutor(client, req.user.id, {
        marital_status:     merged.marital_status,
        spouse_name:        merged.spouse_name,
        spouse_email:       merged.spouse_email,
        spouse_phone:       merged.spouse_phone,
        spouse_is_executor: merged.spouse_is_executor,
      }, plan);

      return { syncResult };
    });

    if (result.notFound) return res.status(404).json({ error: 'User not found.' });
    const syncResult = result.syncResult;

    // spouse_executor_blocked is gone with the cap check that produced it: the
    // Legacy Contact no longer uses a trusted contact slot, so a full trusted
    // contacts list can no longer stop the spouse being designated.
    const responseExtra = {};
    if (syncResult) {
      if (syncResult.email) {
        const owner = await queryOne('SELECT name, inactivity_period_months FROM users WHERE id = $1', [req.user.id]);
        try {
          const previewLink = await generateAccessLink(
            { id: syncResult.id, is_executor: true },
            { purpose: 'executor_preview' }
          );
          await sendEmail({
            to:      syncResult.email,
            subject: `You have been named ${owner.name}'s Legacy Contact on In Good Hands`,
            html:    executorDesignatedEmail({
              recipientName:          syncResult.name,
              ownerName:              owner.name,
              inactivityPeriodMonths: owner.inactivity_period_months || 12,
              accessLink:             previewLink,
              reportDeathLink:        `${CLIENT_URL}/report-passing`,
            }),
          });
        } catch (err) {
          console.error('[users] Spouse executor designation email failed:', err.message);
        }
      } else {
        responseExtra.spouse_executor_email_skipped = true;
      }
    }

    res.json({ success: true, ...responseExtra });
  } catch (err) {
    // The spouse checkbox would have moved the Legacy Contact role in a way
    // that grows the ordinary trusted contacts list past the plan's
    // allowance. The whole save is refused rather than partly applied: the
    // alternative (save everything else and quietly leave the checkbox where
    // it was) tells the owner their profile saved while one field silently did
    // not, and the honest alternatives both cost more than they are worth here
    // (deleting a contact to make room would destroy data the owner entered,
    // and a second "saved, except for this" response shape would need client
    // copy to surface it at all). Refusing loses nothing: ProfilePage.jsx
    // keeps the form as typed and shows this sentence, so the owner makes room
    // and saves again.
    if (err && err.legacyContactCapReached) {
      return res.status(400).json({ error: `${err.message} Your other profile changes were not saved.` });
    }
    if (err.code === '23505') {
      return res.status(409).json({ error: 'That email address is already registered to another account.' });
    }
    // REV-26 (2026-08-26 review): this used to return err.message directly,
    // leaking raw DB/driver error text (SQL fragments, table/column names) to
    // the browser and bypassing the global handler's sanitization (SEC-08,
    // see index.js). Log server-side, return a generic message to the client,
    // matching the pattern already used by other routes (e.g. billing.js's
    // /cancel, documents.js's upload/download routes).
    console.error('[users] Profile update failed:', err.message);
    res.status(500).json({ error: 'Could not save your profile. Please try again.' });
  }
});

router.post('/me/change-password', auth, async (req, res) => {
  const { current_password, new_password } = req.body;
  if (!current_password || !new_password)
    return res.status(400).json({ error: 'Both current and new password are required.' });
  if (new_password.length < 8)
    return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  if (!/[A-Z]/.test(new_password))
    return res.status(400).json({ error: 'New password must contain at least one uppercase letter.' });
  if (!/[0-9]/.test(new_password))
    return res.status(400).json({ error: 'New password must contain at least one number.' });

  const user = await queryOne('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!user || !bcrypt.compareSync(current_password, user.password_hash))
    return res.status(401).json({ error: 'Your current password is incorrect.' });

  const hash = bcrypt.hashSync(new_password, 10);
  // Bumping session_version signs out any other active session on its next
  // request - matches the same invalidation-on-password-change behavior as
  // the forgot-password reset flow (SEC-04).
  await query('UPDATE users SET password_hash = $1, session_version = session_version + 1 WHERE id = $2', [hash, req.user.id]);
  res.json({ success: true });
});

// Normalizing before hashing means "Rex" and " rex " both verify correctly -
// the entropy here is already low, no reason to add whitespace/case as a
// second way for a legitimate user to get locked out of their own answer.
function normalizeSecurityAnswer(answer) {
  return String(answer || '').trim().toLowerCase();
}

// Setting up or changing the security question requires the current account
// password (reauthentication) - this is an additional recovery signal, so
// anyone who could set/replace it without proving they're already the account
// owner could quietly plant their own answer for a future takeover (SEC-05).
router.put('/me/security-question', auth, async (req, res) => {
  const { current_password, question, answer } = req.body;
  if (!current_password) return res.status(400).json({ error: 'Your current password is required to make this change.' });
  if (!question?.trim() || !answer?.trim())
    return res.status(400).json({ error: 'A question and an answer are both required.' });
  if (normalizeSecurityAnswer(answer).length < 3)
    return res.status(400).json({ error: 'Please choose an answer that\'s at least 3 characters.' });

  const user = await queryOne('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!user || !bcrypt.compareSync(current_password, user.password_hash))
    return res.status(401).json({ error: 'Your current password is incorrect.' });

  const answerHash = bcrypt.hashSync(normalizeSecurityAnswer(answer), 10);
  await query(
    'UPDATE users SET security_question = $1, security_answer_hash = $2 WHERE id = $3',
    [question.trim(), answerHash, req.user.id]
  );
  res.json({ success: true });
});

router.delete('/me/security-question', auth, async (req, res) => {
  const { current_password } = req.body;
  if (!current_password) return res.status(400).json({ error: 'Your current password is required to make this change.' });

  const user = await queryOne('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  if (!user || !bcrypt.compareSync(current_password, user.password_hash))
    return res.status(401).json({ error: 'Your current password is incorrect.' });

  await query('UPDATE users SET security_question = NULL, security_answer_hash = NULL WHERE id = $1', [req.user.id]);
  res.json({ success: true });
});

// A customer can view and revoke their view/edit consent for the organization
// they're linked to at any time (org portal spec, section 10). One org per
// customer at a time, so this is at most a single row.
router.get('/me/org-consent', auth, async (req, res) => {
  const row = await queryOne(
    `SELECT oc.view_consent, oc.view_consent_at, oc.edit_consent, oc.edit_consent_at, o.name as organization_name
     FROM organization_customers oc JOIN organizations o ON o.id = oc.organization_id
     WHERE oc.user_id = $1`,
    [req.user.id]
  );
  res.json(row || null);
});

router.put('/me/org-consent/revoke-view', auth, async (req, res) => {
  const row = await queryOne('SELECT id FROM organization_customers WHERE user_id = $1', [req.user.id]);
  if (!row) return res.status(404).json({ error: 'No organization association found.' });
  await query(
    `UPDATE organization_customers SET view_consent = 0, edit_consent = 0 WHERE id = $1`,
    [row.id]
  );
  await query(
    'INSERT INTO user_audit_logs (user_id, action, metadata) VALUES ($1, $2, $3)',
    [req.user.id, 'org_view_consent_revoked', JSON.stringify({ organization_customer_id: row.id })]
  );
  res.json({ success: true });
});

router.put('/me/org-consent/revoke-edit', auth, async (req, res) => {
  const row = await queryOne('SELECT id FROM organization_customers WHERE user_id = $1', [req.user.id]);
  if (!row) return res.status(404).json({ error: 'No organization association found.' });
  await query(`UPDATE organization_customers SET edit_consent = 0 WHERE id = $1`, [row.id]);
  await query(
    'INSERT INTO user_audit_logs (user_id, action, metadata) VALUES ($1, $2, $3)',
    [req.user.id, 'org_edit_consent_revoked', JSON.stringify({ organization_customer_id: row.id })]
  );
  res.json({ success: true });
});

// Logo-in-interface branding (org portal spec, section 12): a customer linked to
// an organization sees that organization's logo and about text, in addition to
// the site's own branding, not in place of it.
router.get('/me/org-branding', auth, async (req, res) => {
  const org = await queryOne(
    `SELECT o.name, o.about, o.logo_url
     FROM organization_customers oc JOIN organizations o ON o.id = oc.organization_id
     WHERE oc.user_id = $1`,
    [req.user.id]
  );
  if (!org) return res.json(null);
  res.json({
    name: org.name,
    about: org.about,
    logo_url: org.logo_url ? await getDownloadUrl(org.logo_url) : null,
  });
});

// Shared by GET and PUT /me/timer so both always return the same
// up-to-date shape (days_left is derived, not stored, so it must be
// recomputed from last_active_at + inactivity_period_months every time).
function buildTimerPayload(user) {
  const period     = user.inactivity_period_months || 12;
  const rawActive  = user.last_active_at;
  const lastActive = rawActive ? new Date(rawActive) : new Date();
  const expiresAt  = new Date(lastActive);
  expiresAt.setMonth(expiresAt.getMonth() + period);
  const msLeft   = expiresAt.getTime() - Date.now();
  const daysLeft = Number.isFinite(msLeft) ? Math.max(0, Math.floor(msLeft / (1000 * 60 * 60 * 24))) : 0;

  return {
    last_active_at:           rawActive || new Date().toISOString(),
    inactivity_period_months: period,
    expires_at:               expiresAt.toISOString(),
    days_left:                daysLeft,
    last_reminder_sent_at:    user.last_reminder_sent_at,
  };
}

router.get('/me/timer', auth, async (req, res) => {
  const user = await queryOne(`
    SELECT last_active_at, inactivity_period_months, last_reminder_sent_at
    FROM users WHERE id = $1
  `, [req.user.id]);
  if (!user) return res.status(404).json({ error: 'User not found' });

  res.json(buildTimerPayload(user));
});

router.put('/me/timer', auth, async (req, res) => {
  const { inactivity_period_months } = req.body;
  const allowed = [2, 3, 6, 12, 18, 24];
  if (!allowed.includes(Number(inactivity_period_months))) {
    return res.status(400).json({ error: 'Invalid period. Choose from: 2, 3, 6, 12, 18, or 24 months.' });
  }
  await query('UPDATE users SET inactivity_period_months = $1 WHERE id = $2', [inactivity_period_months, req.user.id]);

  const user = await queryOne(`
    SELECT last_active_at, inactivity_period_months, last_reminder_sent_at
    FROM users WHERE id = $1
  `, [req.user.id]);
  res.json({ success: true, ...buildTimerPayload(user) });
});

router.post('/me/songs', auth, async (req, res) => {
  const { deezer_id, title, artist, album } = req.body;
  if (!title || !artist) return res.status(400).json({ error: 'title and artist are required' });

  const user = await queryOne('SELECT songs_enabled FROM users WHERE id = $1', [req.user.id]);
  if (!user.songs_enabled) return res.status(403).json({ error: 'Songs feature is not enabled for your account' });

  const count = await queryOne('SELECT COUNT(*)::int as count FROM favourite_songs WHERE user_id = $1', [req.user.id]);
  if (count.count >= 20) return res.status(400).json({ error: 'Maximum 20 songs allowed' });

  const result = await query(
    'INSERT INTO favourite_songs (user_id, deezer_id, title, artist, album) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [req.user.id, deezer_id || null, title, artist, album || null]
  );
  res.status(201).json({ id: result.rows[0].id });
});

router.delete('/me/songs/:songId', auth, async (req, res) => {
  await query('DELETE FROM favourite_songs WHERE id = $1 AND user_id = $2', [req.params.songId, req.user.id]);
  res.json({ success: true });
});

router.post('/me/bucket-list', auth, async (req, res) => {
  const { title, description, planning } = req.body;
  if (!title) return res.status(400).json({ error: 'title is required' });

  const user = await queryOne('SELECT bucket_list_enabled FROM users WHERE id = $1', [req.user.id]);
  if (!user.bucket_list_enabled) return res.status(403).json({ error: 'Bucket list feature is not enabled for your account' });

  const count = await queryOne('SELECT COUNT(*)::int as count FROM bucket_list_items WHERE user_id = $1', [req.user.id]);
  if (count.count >= 50) return res.status(400).json({ error: 'Maximum 50 bucket list items allowed' });

  const result = await query(
    'INSERT INTO bucket_list_items (user_id, title, description, planning) VALUES ($1, $2, $3, $4) RETURNING id',
    [req.user.id, title, description || null, planning || null]
  );
  res.status(201).json({ id: result.rows[0].id });
});

router.delete('/me/bucket-list/:itemId', auth, async (req, res) => {
  await query('DELETE FROM bucket_list_items WHERE id = $1 AND user_id = $2', [req.params.itemId, req.user.id]);
  res.json({ success: true });
});

router.delete('/me', auth, async (req, res) => {
  const { password, vault_password } = req.body;
  if (!password) return res.status(400).json({ error: 'Your account password is required to confirm deletion.' });

  const user = await queryOne('SELECT * FROM users WHERE id = $1 AND is_admin = 0', [req.user.id]);
  if (!user) return res.status(404).json({ error: 'Account not found.' });
  if (!bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Incorrect password. Please check and try again.' });
  }

  const vault = await queryOne('SELECT check_enc FROM digital_vault WHERE user_id = $1', [user.id]);
  if (vault) {
    if (!vault_password) {
      return res.status(400).json({
        error: 'You have a vault set up. Your vault password is also required to delete your account.',
        requires_vault: true,
      });
    }
    const key = deriveKey(vault_password, user.id);
    if (!verifyVaultPassword(vault.check_enc, key)) {
      return res.status(401).json({ error: 'Incorrect vault password. Please check and try again.' });
    }
  }

  // Every R2 object this account owns has to be collected before the users
  // row goes: the rows holding these keys all cascade away with it, and once
  // they are gone nothing can ever find the objects again.
  //
  // REV-21 (2026-08-26 review): only uploaded_documents was collected here.
  // The voice recordings in personal_message_audio_clips (IDEA-01/IDEA-34) and
  // last_moments.audio_r2_key (IDEA-30) cascade-delete their rows on account
  // deletion, but their R2 objects were never touched, orphaning them
  // permanently and contradicting the Privacy Policy's promise that all data
  // including uploaded files is deleted. personal_messages.audio_r2_key is the
  // pre-IDEA-34 single-clip column, normally NULL after the migration in
  // database.js but collected here as well, the same legacy safety net the
  // message delete in sections.js keeps.
  const r2Rows = [
    ...await queryAll('SELECT r2_key FROM uploaded_documents WHERE user_id = $1', [user.id]),
    ...await queryAll(`
      SELECT c.r2_key FROM personal_message_audio_clips c
      JOIN personal_messages m ON m.id = c.message_id
      WHERE m.user_id = $1
    `, [user.id]),
    ...await queryAll('SELECT audio_r2_key AS r2_key FROM personal_messages WHERE user_id = $1 AND audio_r2_key IS NOT NULL', [user.id]),
    ...await queryAll('SELECT audio_r2_key AS r2_key FROM last_moments WHERE user_id = $1 AND audio_r2_key IS NOT NULL', [user.id]),
  ];

  // A deleted account should never keep being billed. Cancel immediately
  // (not cancel_at_period_end) since there's no account left to retain
  // access for. Never let a Stripe hiccup block the deletion itself.
  const sub = await queryOne('SELECT provider, provider_subscription_id FROM subscriptions WHERE user_id = $1', [user.id]);
  if (sub?.provider === 'stripe' && sub.provider_subscription_id) {
    try {
      await stripe.subscriptions.cancel(sub.provider_subscription_id);
    } catch (e) {
      console.error('[delete-account] Stripe cancellation failed:', e.message);
    }
  }

  // REV-31 (2026-08-26 review): this used to delete the R2 files before the
  // users row, so a failed DELETE FROM users (a transient error, or any
  // future FK constraint added to users without a cascade - see database.js
  // for that exact class of bug happening before) would leave the account
  // alive but every one of its files already irreversibly gone from R2, and
  // the dangling uploaded_documents/etc rows pointing at nothing. Reordered
  // to match admin.js's equivalent admin-triggered deletion (DELETE /users/:id):
  // commit the DB row deletion first, then best-effort clean up R2 objects
  // afterward, so a storage hiccup never leaves someone with an account they
  // cannot delete, and a DB hiccup never leaves someone's files deleted out
  // from under a still-live account.
  await query('DELETE FROM users WHERE id = $1', [user.id]);

  for (const row of r2Rows) {
    try { await deleteFile(row.r2_key); } catch { /* continue */ }
  }

  sendEmail({
    to:      user.email,
    subject: 'In Good Hands: Your account has been deleted',
    html:    accountDeletionConfirmEmail({ name: user.name }),
  }).catch(e => console.error('[delete-account] Email failed:', e.message));

  res.json({ success: true });
});

router.post('/me/device-token', auth, async (req, res) => {
  const { token } = req.body;
  await query('UPDATE users SET expo_push_token = $1 WHERE id = $2', [token || null, req.user.id]);
  res.json({ success: true });
});

module.exports = router;
