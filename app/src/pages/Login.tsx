// Login page — dark split-panel style (RHAI chatbot style).
// Markup mirrors static login.html so style.css applies unchanged.
import { useState, useMemo } from 'react';
import { useNavigate, Navigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { useUsers } from '../contexts/UsersContext';
import { fmt } from '../lib/app';

// Stable color hash for the avatar circle on each user row.
const AVATAR_PALETTE = [
  '#10b981', '#3b82f6', '#8b5cf6', '#ec4899',
  '#f59e0b', '#06b6d4', '#84cc16', '#ef4444'
];
function avatarColor(name: string | undefined | null): string {
  let h = 0;
  for (const c of String(name || '')) h = ((h * 31) + c.charCodeAt(0)) | 0;
  return AVATAR_PALETTE[Math.abs(h) % AVATAR_PALETTE.length];
}

export function Login() {
  const { session, signIn } = useAuth();
  const { users } = useUsers();
  const nav = useNavigate();
  const [q, setQ] = useState('');
  const [pickedId, setPickedId] = useState<number | null>(null);

  // The picker lists every account an admin can sign in with locally:
  // the seed USERS + admin-created LOCAL users (LS-backed).
  // SSO accounts are excluded — they authenticate through Entra (the
  // "Sign in with HKU SSO" button above), not through this list.
  // Disabled accounts are hidden: signIn() would refuse them anyway.
  const pickerUsers = useMemo(
    () => users.filter(u => u.source !== 'SSO' && u.enabled !== false),
    [users]
  );

  const list = useMemo(() => {
    const term = q.trim().toLowerCase();
    const sorted = [...pickerUsers].sort((a, b) => a.id - b.id);
    if (!term) return sorted;
    // A colleague searching for himself types whatever he knows himself by —
    // "Mike", "mike.wong", "m.wong@hku.hk". Match the whole phrase against
    // any of the row's fields, OR any single word of it, so a partial name
    // still finds the account instead of an empty list.
    const words = term.split(/\s+/).filter(Boolean);
    return sorted.filter(u => {
      const hay = `${u.username} ${u.displayName} ${u.team} ${u.title} ${u.email ?? ''}`.toLowerCase();
      if (hay.includes(term)) return true;
      return words.some(w => w.length >= 2 && hay.includes(w));
    });
  }, [q, pickerUsers]);

  const picked = pickedId ? pickerUsers.find(u => u.id === pickedId) ?? null : null;

  // Already logged in → bounce to dashboard. Kept below every hook so
  // the hook count never changes between renders.
  if (session) return <Navigate to="/dashboard" replace />;

  const onSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pickedId) return;
    const s = signIn(pickedId);
    if (s) nav('/dashboard', { replace: true });
  };

  // Enter in the search box → pick first row if none picked yet
  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (pickedId) {
        onSubmit(e as unknown as React.FormEvent);
      } else if (list.length > 0) {
        setPickedId(list[0].id);
      }
    }
  };

  return (
    <div className="login-overlay">
      <div className="login-split">

        {/* ── Left: brand + tagline ─────────────────────────────── */}
        <aside className="login-left">
          <div className="login-left-bg"></div>
          <div className="login-left-grid"></div>

          <div className="login-left-content">
            <div>
              <div className="login-brand">
                <span className="dot"></span> HKU <span className="tld">/ ENGG Intranet</span>
              </div>
            </div>

            <div>
              <h1 className="login-tagline">
                Your faculty workspace,<br/><em>ready when you are.</em>
              </h1>
              <p className="login-subtitle">
                Conference room booking, informal leave, task assignments,
                announcements and notifications — all in one place for the
                HKU Faculty of Engineering Office.
              </p>
            </div>

            <div>
              <div className="login-stats">
                <div className="login-stat">
                  <div className="num">~100</div>
                  <div className="lbl">Staff supported</div>
                </div>
                <div className="login-stat">
                  <div className="num">14</div>
                  <div className="lbl">Modules</div>
                </div>
                <div className="login-stat">
                  <div className="num">4</div>
                  <div className="lbl">User roles</div>
                </div>
              </div>
              <div className="login-left-foot" style={{ marginTop: 24 }}>
                HKU Faculty of Engineering · v1119 demo · Single-user
              </div>
            </div>
          </div>
        </aside>

        {/* ── Right: sign-in card ──────────────────────────────── */}
        <main className="login-right">
          <section className="login-card" aria-labelledby="loginTitle">
            <h2 id="loginTitle">Sign in</h2>
            <p className="login-sub">Welcome back — sign in with HKU Single Sign-On to continue.</p>

            {/* Real HKU SSO via Microsoft Entra ID. Wires to /api/sso/login
                which redirects to Azure AD. Until Eric registers the
                redirect URI + grants admin consent, the backend returns a
                friendly 503 page (see server/src/sso.ts). */}
            <button
              type="button"
              className="login-sso-btn"
              onClick={() => { window.location.href = '/api/sso/login'; }}
            >
              <span className="login-sso-icon" aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 21 21" xmlns="http://www.w3.org/2000/svg">
                  <rect x="1" y="1" width="9" height="9" fill="#f25022" />
                  <rect x="11" y="1" width="9" height="9" fill="#7fba00" />
                  <rect x="1" y="11" width="9" height="9" fill="#00a4ef" />
                  <rect x="11" y="11" width="9" height="9" fill="#ffb900" />
                </svg>
              </span>
              Sign in with HKU SSO
            </button>

            <div className="login-divider" role="separator" aria-label="or sign in as demo user">
              <span>or sign in as a demo user</span>
            </div>

            <input
              id="userSearch"
              className="login-search"
              type="text"
              placeholder="Search by name, username or team…"
              autoComplete="off"
              value={q}
              onChange={e => setQ(e.target.value)}
              onKeyDown={onSearchKey}
              autoFocus
            />

            <div
              className="login-user-list"
              role="listbox"
              aria-label="Demo users"
            >
              {list.length === 0 ? (
                <div
                  className="empty"
                  style={{ color: '#6b7280', background: 'transparent', borderColor: '#243447' }}
                >
                  No users match "{q}"
                </div>
              ) : list.map(u => {
                const ini = fmt.initials(u.displayName);
                const color = avatarColor(u.username);
                const isSel = pickedId === u.id;
                return (
                  <div
                    key={u.id}
                    role="option"
                    aria-selected={isSel}
                    className="login-user-row"
                    onClick={() => setPickedId(u.id)}
                    style={isSel ? { borderColor: '#00a884', background: 'rgba(0,168,132,0.10)' } : undefined}
                  >
                    <span className="avatar" style={{ background: color }}>{ini}</span>
                    <div className="meta">
                      <div className="name">
                        {u.displayName}{' '}
                        <span style={{ color: '#6b7280', fontWeight: 400 }}>({u.username})</span>
                      </div>
                      <div className="sub">{u.title} · {u.team}</div>
                    </div>
                    <span className={`role-pill ${u.role}`}>{fmt.role(u.role)}</span>
                  </div>
                );
              })}
            </div>

            <button
              type="button"
              className="login-submit"
              disabled={!pickedId}
              onClick={onSubmit}
            >
              {picked ? `Sign in as ${picked.displayName.split(' ').slice(-1)[0]}` : 'Sign in (select a demo user)'}
            </button>

            <p className="login-tip">
              Tip: try <strong>it_lead</strong> · <strong>oa_lead</strong> · <strong>oa1</strong> · <strong>auditor1</strong>
            </p>
          </section>
        </main>

      </div>
    </div>
  );
}