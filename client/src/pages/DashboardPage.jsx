import { Fragment, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Row, Col, Card, Badge, Spinner } from 'react-bootstrap'
import axios from 'axios'
import { useAuth } from '../context/AuthContext'
import { useSubscription } from '../context/SubscriptionContext'
import OrgBrandingBanner from '../components/OrgBrandingBanner'
import { SECTIONS } from '../constants/sections'

const API = import.meta.env.VITE_API_URL

// ---------------------------------------------------------------------------
// Icon sets (per admin theme)
// ---------------------------------------------------------------------------
const ICON_SETS = {
  classic: {
    how_to_be_remembered: '🕯️',
    legacy_contact:       '🗝️',
    emergency_contact:    '📞',
    trusted_contacts:     '🤝',
    legal_documents:      '📄',
    financial_items:      '💼',
    digital_credentials:  '💻',
    funeral_wishes:       '🕊️',
    doctors:              '🩺',
    medical_records:      '🏥',
    people_to_notify:     '👥',
    property_items:       '🏡',
    personal_messages:    '💌',
    songs_that_define_me: '🎵',
    life_wishes:          '✨',
    'household-info':     '🔑',
    'children-dependants':'👶',
    'pet-care':            '🐾',
    insurance_items:      '🛡️',
    unfinished_business:  '🕊️',
    last_moments:         '🎙️',
    donation_bank:        '🩸',
  },
  heritage: {
    how_to_be_remembered: '🕯️',
    // Not the key this section gets in the classic set above: that key is
    // already property_items here, and two sections in one set must not share
    // a glyph (the same mistake unfinished_business/last_moments made below).
    legacy_contact:       '⚜️',
    emergency_contact:    '📞',
    trusted_contacts:     '🤝',
    legal_documents:      '📜',
    financial_items:      '🪙',
    digital_credentials:  '🔐',
    funeral_wishes:       '🕯️',
    doctors:              '⚕️',
    medical_records:      '🌿',
    people_to_notify:     '🤝',
    property_items:       '🗝️',
    personal_messages:    '✉️',
    songs_that_define_me: '🎼',
    life_wishes:          '🌟',
    'household-info':     '🏠',
    'children-dependants':'👨‍👩‍👧',
    'pet-care':            '🐕',
    insurance_items:      '☂️',
    unfinished_business:  '🕊️',
    // Distinct from unfinished_business's dove above (both landed off the
    // same staging base and originally picked the same emoji) - reuses the
    // mic used for this section in the classic theme instead.
    last_moments:         '🎙️',
    donation_bank:        '❤️',
  },
  modern: {
    how_to_be_remembered: '🕯️',
    legacy_contact:       '🛡️',
    emergency_contact:    '📞',
    trusted_contacts:     '🤝',
    legal_documents:      '📋',
    financial_items:      '💳',
    digital_credentials:  '📱',
    funeral_wishes:       '🕊️',
    doctors:              '📟',
    medical_records:      '💊',
    people_to_notify:     '👨‍👩‍👧‍👦',
    property_items:       '🏘️',
    personal_messages:    '💬',
    songs_that_define_me: '🎸',
    life_wishes:          '🎯',
    'household-info':     '⚙️',
    'children-dependants':'🎒',
    'pet-care':            '🐶',
    insurance_items:      '📑',
    unfinished_business:  '🕊️',
    last_moments:         '🎤',
    donation_bank:        '🅾️',
  },
}

// ---------------------------------------------------------------------------
// Section groups — logical groupings with earthy color palette
// ---------------------------------------------------------------------------
const GROUPS = [
  {
    id:          'legacy',
    label:       'Your Legacy',
    description: 'Who you are, what you love, and what you want to leave behind.',
    cardBg:      'var(--group-legacy-bg, #FBF5E4)',
    cardBorder:  'var(--group-legacy-border, #E8D8A8)',
    startedBorder: 'var(--group-legacy-pill, #C9A84C)',
    iconBg:      'var(--group-legacy-icon, #F5EAC8)',
  },
  {
    id:          'people',
    label:       'Your People',
    description: 'The important people in your life and who should be involved.',
    cardBg:      'var(--group-people-bg, #F7EDE7)',
    cardBorder:  'var(--group-people-border, #E4C8B4)',
    startedBorder: 'var(--group-people-pill, #B87A50)',
    iconBg:      'var(--group-people-icon, #EDD8C8)',
  },
  {
    id:          'wishes',
    label:       'Your Wishes',
    description: "How you'd like to be cared for, and how you'd like to be laid to rest.",
    cardBg:      'var(--group-wishes-bg, #EEF4EE)',
    cardBorder:  'var(--group-wishes-border, #C4DCC4)',
    startedBorder: 'var(--group-wishes-pill, #5A9A5A)',
    iconBg:      'var(--group-wishes-icon, #D8ECD8)',
  },
  {
    id:          'affairs',
    label:       'Your Affairs',
    description: 'Your documents, assets, finances, and practical matters.',
    cardBg:      'var(--group-affairs-bg, #EEEAE5)',
    cardBorder:  'var(--group-affairs-border, #D4CCC4)',
    startedBorder: 'var(--group-affairs-pill, #8A7A6A)',
    iconBg:      'var(--group-affairs-icon, #E0D8D0)',
  },
]

// FREE_ROUTES and the premium boundary that used it are gone (2026-10-04).
// Every section is reachable on every plan; the vault sections are capped
// rather than gated. See docs/FREE_VAULT_PLAN.md.


// ---------------------------------------------------------------------------
// Sections — each assigned to a group, with a warm description.
// Extracted to client/src/constants/sections.js (IDEA-39) so the canonical
// section order/metadata can also drive the prev/next "journey" navigation
// footer on each section page, not just this dashboard.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
export default function DashboardPage() {
  const { user }       = useAuth()
  const { isPremiumConfirmed } = useSubscription()
  const navigate       = useNavigate()
  const [completion, setCompletion]   = useState({})
  const [loading, setLoading]         = useState(true)
  const [iconSet, setIconSet]         = useState('classic')
  // Groups the user has manually re-expanded after they collapsed to a
  // finished summary row. Session-only: resets on reload, never persisted.
  const [expandedGroups, setExpandedGroups] = useState(() => new Set())

  useEffect(() => {
    axios.get(`${API}/sections/completion`)
      .then(r => setCompletion(r.data))
      .catch(() => {})
      .finally(() => setLoading(false))
    axios.get(`${API}/settings`)
      .then(r => { if (r.data.site_icon_set) setIconSet(r.data.site_icon_set) })
      .catch(() => {})
  }, [])

  const isStarted = s => (completion[s.id] ?? 0) > 0
  const count     = s => completion[s.id] ?? null
  const icons     = ICON_SETS[iconSet] || ICON_SETS.classic

  const startedCount = SECTIONS.filter(isStarted).length
  const isNewUser    = startedCount === 0
  const nextSection   = SECTIONS.find(s => !isStarted(s)) || SECTIONS[0]
  const progressPct   = Math.round((startedCount / SECTIONS.length) * 100)

  // "Continue where you left off": walk sections in the order they actually
  // appear on the page (group by group, in GROUPS order; within a group, in
  // SECTIONS order) and suggest the first one that hasn't been started yet.
  // Deliberately re-derived from the live GROUPS/SECTIONS arrays rather than
  // hardcoding a section, so an independent reordering of either array (e.g.
  // by "warmth") is picked up automatically.
  const nextIncompleteSection = GROUPS
    .flatMap(group => SECTIONS.filter(s => s.group === group.id))
    .find(s => !isStarted(s))

  if (loading) return (
    <div className="text-center py-5">
      <Spinner animation="border" style={{ color: 'var(--green-800)' }} />
    </div>
  )

  return (
    <div style={{ maxWidth: 900, margin: '0 auto' }}>

      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <div className="hero-panel mb-4">
        <div className="d-flex align-items-center gap-2 flex-wrap" style={{ marginBottom: 8 }}>
          <span style={{
            fontSize: '0.72rem', fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase',
            color: 'var(--green-700)', fontFamily: 'var(--ui-font, inherit)',
          }}>
            {isNewUser ? `Welcome, ${user?.name?.split(' ')[0]}` : `Welcome back, ${user?.name?.split(' ')[0]}`}
          </span>
          {isPremiumConfirmed && (
            <span style={{
              display: 'inline-flex', alignItems: 'center', gap: 5,
              fontSize: '0.72rem', fontWeight: 700, letterSpacing: '0.03em',
              color: 'var(--green-900)', background: 'var(--gold-light, #E8B97A)',
              borderRadius: 12, padding: '4px 11px', fontFamily: 'var(--ui-font, inherit)',
            }}>
              ✨ PREMIUM
            </span>
          )}
        </div>
        <h2 style={{
          color: 'var(--heading-color, var(--green-900))', fontFamily: 'var(--heading-font, Georgia, serif)', fontWeight: 700,
          fontSize: '2rem', lineHeight: 1.25, margin: '0 0 12px', maxWidth: '22ch',
        }}>
          Your <mark>story</mark> is waiting to be told
        </h2>
        <p className="text-muted mb-3" style={{ maxWidth: 540, lineHeight: 1.65, fontFamily: 'var(--body-font, inherit)' }}>
          You have {SECTIONS.length} sections to work through, at whatever pace feels right for you.
          There is no right order, and no rush.
        </p>

        {/* ── Overall plan progress ───────────────────────────────────────── */}
        <div style={{ maxWidth: 420, marginBottom: 22 }}>
          <div className="d-flex align-items-baseline justify-content-between" style={{ marginBottom: 6 }}>
            <span style={{
              fontSize: '0.72rem', fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase',
              color: 'var(--green-700)', fontFamily: 'var(--ui-font, inherit)',
            }}>
              Your plan so far
            </span>
            <span style={{ fontSize: '0.85rem', fontWeight: 700, color: 'var(--green-800)', fontFamily: 'var(--ui-font, inherit)' }}>
              {progressPct}%
            </span>
          </div>
          <div
            role="progressbar"
            aria-valuenow={startedCount}
            aria-valuemin={0}
            aria-valuemax={SECTIONS.length}
            aria-label={`${startedCount} of ${SECTIONS.length} sections started, ${progressPct} percent`}
            style={{ height: 10, borderRadius: 8, background: 'var(--green-100)', overflow: 'hidden' }}
          >
            <div style={{
              height: '100%',
              width: `${progressPct}%`,
              background: 'var(--progress-fill, var(--green-800))', borderRadius: 8,
              transition: 'width 0.4s ease',
            }} />
          </div>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.78rem', marginTop: 6, marginBottom: 0, fontFamily: 'var(--ui-font, inherit)' }}>
            {startedCount} of {SECTIONS.length} sections started
          </p>
        </div>

        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <button type="button" className="btn btn-primary" style={{ fontWeight: 600, padding: '10px 22px', fontFamily: 'var(--ui-font, inherit)' }}
            onClick={() => navigate(nextSection.route)}>
            {isNewUser ? 'Start my plans →' : 'Continue my plans →'}
          </button>
          <button type="button" className="btn btn-outline-primary" style={{ fontWeight: 600, padding: '10px 22px', fontFamily: 'var(--ui-font, inherit)' }}
            onClick={() => navigate('/export')}>
            Export as PDF
          </button>
        </div>
      </div>

      <OrgBrandingBanner />

      {/* ── Onboarding welcome (shown only when no sections started) ───────── */}
      {isNewUser && (
        <div style={{
          background: 'linear-gradient(135deg, var(--green-50), var(--gold-50))',
          border: '1px solid var(--green-100)',
          borderRadius: 12, padding: '28px 32px', marginBottom: 28,
        }}>
          <h5 style={{ color: 'var(--green-900)', fontFamily: 'var(--heading-font, Georgia, serif)', marginBottom: 8 }}>
            A few good places to begin
          </h5>
          <p style={{ color: 'var(--text-muted)', lineHeight: 1.7, marginBottom: 20, maxWidth: 560, fontFamily: 'var(--body-font, inherit)' }}>
            Most people start with what feels most urgent or most personal to them.
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 20 }}>
            {[
              { label: 'How I\'d Like to Be Remembered', route: '/sections/how-to-be-remembered' },
              { label: 'Funeral and End-of-Life Wishes',  route: '/sections/funeral-wishes' },
              { label: 'Emergency Contact',               route: '/sections/emergency-contact' },
              { label: 'Messages to Loved Ones',          route: '/sections/messages' },
            ].map(s => (
              <button
                key={s.route}
                onClick={() => navigate(s.route)}
                style={{
                  background: '#fff', border: '1px solid var(--green-100)',
                  borderRadius: 8, padding: '8px 16px',
                  color: 'var(--green-800)', fontSize: '0.88rem',
                  cursor: 'pointer', fontFamily: 'var(--ui-font, inherit)',
                }}
              >
                {s.label}
              </button>
            ))}
          </div>
          <p style={{ color: 'var(--text-muted)', fontSize: '0.82rem', marginBottom: 0, fontFamily: 'var(--body-font, inherit)' }}>
            Or simply scroll down and click any section that calls to you.
          </p>
        </div>
      )}

      {/* ── Continue where you left off ──────────────────────────────────── */}
      {nextIncompleteSection && (
        <p style={{
          fontSize: '0.82rem', color: 'var(--text-muted)', margin: '0 0 18px', fontFamily: 'var(--ui-font, inherit)',
        }}>
          Next:{' '}
          <button
            type="button"
            onClick={() => navigate(nextIncompleteSection.route)}
            style={{
              background: 'none', border: 'none', padding: 0,
              color: 'var(--green-800)', fontWeight: 700, textDecoration: 'underline',
              cursor: 'pointer', fontFamily: 'inherit', fontSize: 'inherit',
            }}
          >
            {nextIncompleteSection.label}
          </button>
        </p>
      )}

      {/* ── Section groups ─────────────────────────────────────────────────── */}
      {GROUPS.map((group, gi) => {
        // Vault-protected sections are listed last within their group and
        // introduced by their own heading row, so a user can see at a glance
        // which parts of their plan are encrypted behind the vault password
        // rather than having to remember. The split is driven by the
        // vaultProtected flag in constants/sections.js (mirroring
        // server/lib/vaultSections.js), not by group membership, so it keeps
        // working if a vault section is ever moved to another group. Nothing
        // here is a plan boundary: every section is open on every plan.
        const inGroup        = SECTIONS.filter(s => s.group === group.id)
        const groupSections  = [...inGroup.filter(s => !s.vaultProtected), ...inGroup.filter(s => s.vaultProtected)]
        const firstVaultSectionId = groupSections.find(s => s.vaultProtected)?.id
        const groupStarted  = groupSections.filter(isStarted).length
        // A group only collapses once every section in it has at least one
        // entry, the same "started" signal the overall progress bar uses.
        // A brand-new account (nothing started anywhere) never sees this.
        const groupComplete = groupSections.length > 0 && groupStarted === groupSections.length
        const groupCollapsed = groupComplete && !expandedGroups.has(group.id)
        const expandGroup = () => setExpandedGroups(prev => {
          const next = new Set(prev)
          next.add(group.id)
          return next
        })

        return (
          <div key={group.id} style={{ marginBottom: gi < GROUPS.length - 1 ? 36 : 0 }}>

            {/* The "Premium sections" divider that used to sit here is gone
                (2026-10-04). It announced a boundary that no longer exists:
                the vault sections are open on every plan and capped instead,
                so there is nothing below this point that a free user cannot
                reach. The per-section caps are surfaced by PlanLimitNotice on
                the sections themselves, which is where they are actually
                relevant. See docs/FREE_VAULT_PLAN.md. */}

            {groupCollapsed ? (
              /* Finished group: collapsed to a single summary row */
              <button
                type="button"
                onClick={expandGroup}
                aria-expanded={false}
                aria-label={`${group.label}, all ${groupSections.length} sections started. Expand to view.`}
                style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  width: '100%', gap: 12,
                  background: group.cardBg,
                  border: `1px var(--card-border-style, solid) ${group.cardBorder}`,
                  borderRadius: 12, padding: '14px 20px',
                  cursor: 'pointer', textAlign: 'left', fontFamily: 'inherit',
                }}
              >
                <span className="d-flex align-items-center gap-2" style={{ minWidth: 0 }}>
                  <span style={{
                    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                    width: 26, height: 26, borderRadius: '50%', flexShrink: 0,
                    background: group.startedBorder, color: 'var(--group-pill-text, #ffffff)',
                    fontSize: '0.82rem', fontWeight: 700,
                  }}>
                    ✓
                  </span>
                  <h5 style={{
                    color: 'var(--green-900)', marginBottom: 0,
                    fontFamily: 'var(--heading-font, Georgia, serif)', fontSize: '1.15rem',
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>
                    {group.label}
                  </h5>
                </span>
                <span style={{
                  fontSize: '0.8rem', fontWeight: 700, color: group.startedBorder, flexShrink: 0,
                  fontFamily: 'var(--ui-font, inherit)',
                }}>
                  {groupStarted} of {groupSections.length}
                </span>
              </button>
            ) : (
              <>
                {/* Group heading */}
                <div style={{ marginBottom: 14 }}>
                  <div className="d-flex align-items-baseline gap-2 flex-wrap">
                    <h5 style={{
                      color: 'var(--green-900)', marginBottom: 0,
                      fontFamily: 'var(--heading-font, Georgia, serif)', fontSize: '1.25rem',
                    }}>
                      {group.label}
                    </h5>
                    <span
                      aria-label={`${groupStarted} of ${groupSections.length} sections done in ${group.label}`}
                      style={{
                        fontSize: '0.72rem',
                        fontWeight: 700,
                        fontVariantNumeric: 'tabular-nums',
                        color: group.startedBorder,
                        background: group.iconBg,
                        border: `1px solid ${group.cardBorder}`,
                        borderRadius: 10,
                        padding: '1px 8px',
                        lineHeight: 1.6,
                        fontFamily: 'var(--ui-font, inherit)',
                      }}
                    >
                      {groupStarted} of {groupSections.length} done
                    </span>
                  </div>
                  <p style={{ color: 'var(--text-muted)', fontSize: '0.82rem', marginBottom: 0, marginTop: 2, fontFamily: 'var(--body-font, inherit)' }}>
                    {group.description}
                  </p>
                </div>

                {/* Cards */}
                <Row className="g-3">
                  {groupSections.map(section => {
                const started  = isStarted(section)
                const cnt      = count(section)
                // Every section is reachable on every plan since 2026-10-04.
                // The vault sections are capped rather than gated, and the cap
                // is surfaced on the section itself where it is relevant, so a
                // tile no longer needs a locked state at all.
                const handleClick = () => navigate(section.route)
                return (
                  <Fragment key={section.id}>

                  {/* Heading for the vault-protected part of this group. One
                      short line only: the mechanics of vault release, and who
                      can eventually open the vault, are explained on the
                      Legacy Contact page, which is where that decision is
                      actually made. */}
                  {section.id === firstVaultSectionId && (
                    <Col xs={12} style={{ marginTop: 10 }}>
                      <div className="d-flex align-items-baseline gap-2 flex-wrap">
                        <span style={{
                          fontSize: '0.72rem', fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase',
                          color: group.startedBorder, background: group.iconBg,
                          border: `1px solid ${group.cardBorder}`, borderRadius: 10, padding: '2px 10px',
                          fontFamily: 'var(--ui-font, inherit)',
                        }}>
                          🔒 Vault protected
                        </span>
                      </div>
                      <p style={{ color: 'var(--text-muted)', fontSize: '0.82rem', margin: '6px 0 0', fontFamily: 'var(--body-font, inherit)' }}>
                        What you type into these sections is encrypted with a vault password that only you
                        know. You create it the first time you open one, and that same password unlocks them.
                        Uploaded files are stored securely but are not sealed with your vault password.
                      </p>
                    </Col>
                  )}

                  <Col xs={12} sm={6} lg={4}>
                    <Card
                      className="h-100"
                      role="button"
                      tabIndex={0}
                      aria-label={`${section.label}${section.vaultProtected ? ', vault protected' : ''}${started ? `, ${count(section)} items recorded` : ', not started'}`}
                      style={{
                        cursor: 'pointer',
                        background: group.cardBg,
                        border: `1px var(--card-border-style, solid) ${group.cardBorder}`,
                        transition: 'box-shadow 0.15s, transform 0.1s',
                        boxShadow: 'none',
                      }}
                      onClick={handleClick}
                      onKeyDown={e => (e.key === 'Enter' || e.key === ' ') && handleClick()}
                      onMouseEnter={e => {
                        e.currentTarget.style.boxShadow = '0 4px 16px rgba(0,0,0,0.10)'
                        e.currentTarget.style.transform = 'translateY(-1px)'
                      }}
                      onMouseLeave={e => {
                        e.currentTarget.style.boxShadow = 'none'
                        e.currentTarget.style.transform = ''
                      }}
                    >
                      <Card.Body className="d-flex flex-column" style={{ padding: '16px' }}>

                        {/* Marks the card itself, so the label travels with the
                            section even when the heading above has scrolled
                            out of view. */}
                        {section.vaultProtected && (
                          <span style={{
                            display: 'inline-flex', alignItems: 'center', gap: 4,
                            fontSize: '0.65rem', fontWeight: 700, letterSpacing: '0.05em',
                            textTransform: 'uppercase', color: group.startedBorder,
                            marginBottom: 5, fontFamily: 'var(--ui-font, inherit)',
                          }}>
                            🔒 Vault
                          </span>
                        )}

                        {/* Title */}
                        <p style={{
                          fontWeight: 600,
                          color: 'var(--green-900)',
                          marginBottom: 6,
                          fontSize: '0.88rem',
                          lineHeight: 1.35,
                          fontFamily: 'var(--body-font, inherit)',
                        }}>
                          {section.label}
                        </p>

                        {/* Description */}
                        <p style={{
                          fontSize: '0.78rem',
                          color: 'var(--text-muted)',
                          lineHeight: 1.55,
                          marginBottom: 0,
                          flex: 1,
                          fontFamily: 'var(--body-font, inherit)',
                        }}>
                          {section.description}
                        </p>

                        {/* Bottom: status left, icon right */}
                        <div className="d-flex justify-content-between align-items-end mt-3">
                          <div>
                            {!started && (
                              <Badge bg={null} style={{
                                fontSize: '0.67rem',
                                background: group.startedBorder,
                                color: 'var(--group-pill-text, #ffffff)',
                                fontWeight: 600,
                                border: 'none',
                                padding: '3px 8px',
                                fontFamily: 'var(--ui-font, inherit)',
                              }}>
                                Not started
                              </Badge>
                            )}
                            {cnt !== null && cnt > 0 && (
                              <span style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--green-800)', fontFamily: 'var(--ui-font, inherit)' }}>
                                {cnt} {cnt === 1 ? 'item' : 'items'}
                              </span>
                            )}
                          </div>
                          <span style={{
                            fontSize: '2.6rem', lineHeight: 1, flexShrink: 0,
                            display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                            width: '3.2rem', height: '3.2rem', borderRadius: '50%',
                            background: group.iconBg,
                          }}>
                            {icons[section.id] || section.icon}
                          </span>
                        </div>

                      </Card.Body>
                    </Card>
                  </Col>
                  </Fragment>
                )
              })}
                </Row>
              </>
            )}
          </div>
        )
      })}

    </div>
  )
}
