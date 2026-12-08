// Admin users — list LOCAL/DEMO seed users + admin-managed SSO users.
//
// The two sources are rendered in one view:
//   - LOCAL/DEMO seed users: editable via the existing LS overlay
//     (`UserAdmin.setRole` / `setEnabled`) — no add/delete; the seed is part
//     of the source code, not the runtime.
//   - SSO users (source === 'SSO'): editable + deletable via /api/sso/users.
//     Admins add rows through the "+ Add SSO user" modal. Email is the
//     match key used by the FE bridge when an Azure ID-token comes back.
//
// Email column is shown for both. For seed users it's almost always empty —
// those accounts pre-date the email-as-identity bridge and are selectable
// only via the local /login picker.
//
// Role assignment is assisted by an inline permission guide (matrix in
// src/lib/rolePermissions.ts). The guide renders as a collapsible card
// above the table and as an inline tooltip under each row's role <select>
// so admins can see what they're granting before they save.
import { useEffect, useMemo, useState } from 'react';
import { AppShell } from '../components/AppShell';
import { UserAdmin, isSeedUser } from '../lib/userAdmin';
import { SsoUsers, type SsoUserView } from '../lib/api/ssoUsers';
import { fmt, escapeHtml } from '../lib/app';
import {
  ROLE_PERMISSIONS,
  CAPABILITY_GROUPS,
  getRolePermission,
  roleCan
} from '../lib/rolePermissions';
import type { User as AppUserT, Role as AppRoleT } from '../lib/types';

type SourceFilter = 'ALL' | 'LOCAL' | 'DEMO' | 'SSO';
type RoleFilter = AppRoleT | 'ALL';

export function AdminUsers() {
  const [rev, setRev] = useState(0);
  const [search, setSearch] = useState('');
  const [source, setSource] = useState<SourceFilter>('ALL');
  const [role, setRole] = useState<RoleFilter>('ALL');
  const [team, setTeam] = useState<string>('ALL');

  const [ssoUsers, setSsoUsers] = useState<SsoUserView[]>([]);
  const [ssoLoading, setSsoLoading] = useState(true);
  const [ssoError, setSsoError] = useState<string | null>(null);
  const [addingSso, setAddingSso] = useState(false);
  const [addingLocal, setAddingLocal] = useState(false);
  const [showRoleGuide, setShowRoleGuide] = useState(true);

  const reloadSso = async () => {
    setSsoLoading(true);
    setSsoError(null);
    try {
      const r = await SsoUsers.list();
      setSsoUsers(r.users);
    } catch (e: any) {
      setSsoError((e as Error)?.message || 'Failed to load SSO users');
    } finally {
      setSsoLoading(false);
    }
  };

  useEffect(() => { reloadSso(); }, []);

  const all = useMemo<AppUserT[]>(() => {
    // Seed users first (with overrides applied), then SSO users.
    // `rev` is in the deps on purpose: UserAdmin.all() reads the shared
    // directory, which changes when an admin edits or creates an account.
    return [...UserAdmin.all(), ...ssoUsers];
  }, [ssoUsers, rev]); // eslint-disable-line react-hooks/exhaustive-deps

  const list = useMemo(() => {
    let l = all;
    if (source !== 'ALL') l = l.filter(u => u.source === source);
    if (role !== 'ALL')   l = l.filter(u => u.role === role);
    if (team !== 'ALL')   l = l.filter(u => u.team === team);
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      l = l.filter(u =>
        u.displayName.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q) ||
        u.title.toLowerCase().includes(q) ||
        (u.email ?? '').toLowerCase().includes(q)
      );
    }
    return l.sort((a, b) =>
      a.team.localeCompare(b.team) ||
      a.displayName.localeCompare(b.displayName)
    );
  }, [all, search, role, team, source]);

  const counts = useMemo(() => {
    const enabledCount = all.filter(u => u.enabled).length;
    return {
      total: all.length,
      enabled: enabledCount,
      disabled: all.length - enabledCount,
      admins: all.filter(u => u.role === 'ADMIN').length,
      taskManagers: all.filter(u => u.role === 'TASK_MANAGER').length,
      auditors: all.filter(u => u.role === 'AUDITOR').length,
      seed: UserAdmin.counts().seed,
      created: UserAdmin.counts().created,
      sso: ssoUsers.length
    };
  }, [all, ssoUsers]); // eslint-disable-line react-hooks/exhaustive-deps

  const teams = useMemo(
    () => Array.from(new Set(all.map(u => u.team))).sort(),
    [all]
  );

  const onChange = () => setRev(v => v + 1);

  return (
    <AppShell title="Users">
      <div className="page-header">
        <div>
          <h1>Users</h1>
          <div className="page-header__sub">
            {counts.total} total · {counts.enabled} enabled · {counts.admins} admins · {counts.taskManagers} task managers · {counts.auditors} auditors
            {' · '}
            <span className="text-muted">{counts.seed} seed + {counts.created} created + {counts.sso} SSO</span>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn" onClick={() => setAddingLocal(true)}>+ Add user</button>
          <button className="btn" onClick={() => setAddingSso(true)}>+ Add SSO user</button>
        </div>
      </div>

      {ssoError && (
        <div className="alert alert--danger" style={{ marginBottom: 12 }}>
          Failed to load SSO allowlist: {escapeHtml(ssoError)}.{' '}
          <button className="btn btn--ghost btn--sm" onClick={reloadSso}>Retry</button>
        </div>
      )}

      <RoleGuidePanel open={showRoleGuide} onToggle={() => setShowRoleGuide(o => !o)} />

      <div className="toolbar">
        <input
          className="form__input"
          style={{ maxWidth: 240 }}
          placeholder="🔎 Search name, username, title, email"
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
        <span className="text-muted text-sm">Source</span>
        <select className="form__select" style={{ width: 'auto' }} value={source} onChange={e => setSource(e.target.value as SourceFilter)}>
          <option value="ALL">All</option>
          <option value="LOCAL">LOCAL</option>
          <option value="DEMO">DEMO</option>
          <option value="SSO">SSO</option>
        </select>
        <span className="text-muted text-sm">Role</span>
        <select className="form__select" style={{ width: 'auto' }} value={role} onChange={e => setRole(e.target.value as RoleFilter)}>
          <option value="ALL">Any</option>
          <option value="USER">User</option>
          <option value="TASK_MANAGER">Task Manager</option>
          <option value="ADMIN">Administrator</option>
          <option value="AUDITOR">Auditor</option>
        </select>
        <span className="text-muted text-sm">Team</span>
        <select className="form__select" style={{ width: 'auto' }} value={team} onChange={e => setTeam(e.target.value)}>
          <option value="ALL">All teams</option>
          {teams.map(t => <option key={t} value={t}>{t}</option>)}
        </select>
      </div>

      {list.length === 0 ? (
        <div className="card empty">No users match your filters.</div>
      ) : (
        <div className="card" style={{ padding: 0 }}>
          <div className="table-wrap">
            <table className="table table--hover">
              <thead>
                <tr>
                  <th>Name</th><th>Email</th><th>Team / Location</th><th>Title</th>
                  <th>Role</th><th>Source</th><th>Status</th><th></th>
                </tr>
              </thead>
              <tbody>
                {list.map(u => (
                  <Row
                    key={`${u.source}:${u.id}`}
                    u={u}
                    onChange={onChange}
                    onSsoChanged={reloadSso}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {addingSso && (
        <AddSsoModal
          onClose={() => setAddingSso(false)}
          onSaved={async () => { setAddingSso(false); await reloadSso(); }}
        />
      )}

      {addingLocal && (
        <AddLocalUserModal
          onClose={() => setAddingLocal(false)}
          onSaved={() => { setAddingLocal(false); onChange(); }}
        />
      )}

      {ssoLoading && ssoUsers.length === 0 && (
        <div className="text-muted text-sm" style={{ marginTop: 8 }}>Loading SSO allowlist…</div>
      )}
    </AppShell>
  );
}

function Row({
  u,
  onChange,
  onSsoChanged
}: {
  u: AppUserT;
  onChange: () => void;
  onSsoChanged: () => Promise<void>;
}) {
  const isSso = u.source === 'SSO';
  const isSeed = isSeedUser(u.id);
  const isLsCreated = !isSso && !isSeed;
  const [editing, setEditing] = useState(false);
  const [registeringSso, setRegisteringSso] = useState(false);
  const [busy, setBusy] = useState(false);

  const onToggleEnabled = async () => {
    setBusy(true);
    try {
      if (isSso) {
        await SsoUsers.update(u.id, { enabled: !u.enabled });
        await onSsoChanged();
      } else if (isLsCreated) {
        await UserAdmin.toggleCreatedEnabled(u.id, !u.enabled);
        onChange();
      } else {
        await UserAdmin.setEnabled(u.id, !u.enabled);
        onChange();
      }
    } finally {
      setBusy(false);
    }
  };

  const onChangeRole = async (e: React.ChangeEvent<HTMLSelectElement>) => {
    const next = e.target.value as AppRoleT;
    setBusy(true);
    try {
      if (isSso) {
        await SsoUsers.update(u.id, { role: next });
        await onSsoChanged();
      } else if (isLsCreated) {
        await UserAdmin.setCreatedRole(u.id, next);
        onChange();
      } else {
        await UserAdmin.setRole(u.id, next);
        onChange();
      }
    } finally {
      setBusy(false);
    }
  };

  const onDelete = async () => {
    if (isSso) {
      if (!confirm(`Delete SSO user "${u.displayName}" (${u.email})? This cannot be undone.`)) return;
      await SsoUsers.remove(u.id);
      await onSsoChanged();
    } else if (isLsCreated) {
      if (!confirm(`Delete local user "${u.displayName}"? This cannot be undone.`)) return;
      await UserAdmin.deleteLocalUser(u.id);
      onChange();
    }
  };

  const roleColor: Record<AppRoleT, string> = {
    USER: 'muted', TASK_MANAGER: 'primary', ADMIN: 'danger', AUDITOR: 'info'
  };
  const sourceColor: Record<AppUserT['source'], string> = {
    LOCAL: 'muted', DEMO: 'primary', SSO: 'info'
  };

  return (
    <>
      <tr>
        <td>
          <strong>{escapeHtml(u.displayName)}</strong>
          <div className="text-muted text-sm"><code>{escapeHtml(u.username)}</code></div>
        </td>
        <td>
          {u.email
            ? <code className="text-sm">{escapeHtml(u.email)}</code>
            : <span className="text-muted text-sm">—</span>}
        </td>
        <td>{escapeHtml(u.team)}</td>
        <td>{escapeHtml(u.title)}</td>
        <td>
          <select
            className={`form__select`}
            style={{ width: 'auto', padding: '2px 6px', fontSize: 13 }}
            value={u.role}
            onChange={onChangeRole}
            disabled={!isSso && false /* seed users stay editable in role */ && false}
          >
            <option value="USER">User</option>
            <option value="TASK_MANAGER">Task Manager</option>
            <option value="ADMIN">Administrator</option>
            <option value="AUDITOR">Auditor</option>
          </select>
          {' '}
          <span className={`badge badge--${roleColor[u.role]}`}>{fmt.role(u.role)}</span>
          <div className="text-muted text-sm" style={{ marginTop: 4, lineHeight: 1.35 }}>
            <RoleTip role={u.role} />
          </div>
        </td>
        <td><span className={`badge badge--${sourceColor[u.source]}`}>{escapeHtml(u.source)}</span></td>
        <td>
          {u.enabled
            ? <span className="badge badge--success">Enabled</span>
            : <span className="badge badge--danger">Disabled</span>}
        </td>
        <td className="actions">
          <button className="btn btn--ghost btn--sm" onClick={onToggleEnabled} disabled={busy}>
            {u.enabled ? 'Disable' : 'Enable'}
          </button>
          {' '}
          {/* Every row can be opened and edited — the location (team),
              title, role and enabled flag all take effect on save and
              show up in the overview straight away. */}
          <button className="btn btn--ghost btn--sm" onClick={() => setEditing(true)}>Edit</button>
          {isSso ? (
            <>
              {' '}
              <button className="btn btn--ghost btn--sm" style={{ color: 'var(--color-danger)' }} onClick={onDelete}>Delete</button>
            </>
          ) : isLsCreated ? (
            <>
              {' '}
              <button className="btn btn--ghost btn--sm" onClick={() => setRegisteringSso(true)}>+ Allow SSO</button>
              {' '}
              <button className="btn btn--ghost btn--sm" style={{ color: 'var(--color-danger)' }} onClick={onDelete}>Delete</button>
            </>
          ) : (
            <>
              {' '}
              <button className="btn btn--ghost btn--sm" onClick={() => setRegisteringSso(true)}>+ Allow SSO</button>
            </>
          )}
        </td>
      </tr>
      {editing && isSso && (
        <EditSsoModal
          u={u as SsoUserView}
          onClose={() => setEditing(false)}
          onSaved={async () => { setEditing(false); await onSsoChanged(); }}
        />
      )}
      {editing && !isSso && (
        <EditLocalUserModal
          u={u}
          onClose={() => setEditing(false)}
          onSaved={async () => { setEditing(false); onChange(); }}
        />
      )}
      {registeringSso && !isSso && (
        <RegisterLocalForSsoModal
          u={u}
          onClose={() => setRegisteringSso(false)}
          onSaved={async () => { setRegisteringSso(false); await onSsoChanged(); }}
        />
      )}
    </>
  );
}

/** Add a brand-new LOCAL user — persisted to the shared directory, so
 *  the account shows up on the /login picker of EVERY browser (not just
 *  the one the admin used). The admin can later click "+ Allow SSO" on
 *  this row to register them in the SSO allowlist with their email. */
function AddLocalUserModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [displayName, setDisplayName] = useState('');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<AppRoleT>('USER');
  const [team, setTeam] = useState('');
  const [title, setTitle] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const emailValid = !email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

  // The Save button stays clickable — the admin is told exactly what is
  // still missing instead of being met with a dead button.
  const missing: string[] = [];
  if (!displayName.trim()) missing.push('Display name');
  if (!emailValid) missing.push('a valid Email address');

  const onSubmit = async () => {
    if (missing.length > 0) {
      setErr(`Still needed before saving: ${missing.join(', ')}.`);
      return;
    }
    setSubmitting(true);
    setErr(null);
    try {
      await UserAdmin.createLocalUser({
        displayName: displayName.trim(),
        username: username.trim() || undefined,
        email: email.trim() || undefined,
        role,
        team: team.trim() || 'Unassigned',
        title: title.trim()
      });
      await onSaved();
    } catch (e: any) {
      setErr((e as Error)?.message || 'Failed to create');
      setSubmitting(false);
    }
  };

  return (
    <ModalShell title="Add user" onClose={onClose}>
      <p className="text-muted text-sm" style={{ marginBottom: 12 }}>
        Creates a new LOCAL user in the shared directory. They appear in the
        <code> /login</code> picker of every browser straight away, and can be
        promoted to SSO via <code>+ Allow SSO</code> later.
      </p>
      <div className="form__row">
        <label className="form__label" htmlFor="localDisplayName">Display name <span style={{ color: 'var(--color-danger)' }}>*</span></label>
        <input
          id="localDisplayName"
          className="form__input"
          value={displayName}
          onChange={e => setDisplayName(e.target.value)}
          autoFocus
        />
        {!displayName.trim() && (
          <span className="form__hint" style={{ color: 'var(--color-danger)' }}>Required — the name shown in the directory and the picker.</span>
        )}
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="localUsername">Username</label>
        <input
          id="localUsername"
          className="form__input"
          placeholder="(auto — derived from display name)"
          value={username}
          onChange={e => setUsername(e.target.value)}
          autoComplete="off"
        />
        <span className="form__hint text-muted">Used for sign-in on <code>/login</code>. Leave blank to derive from display name.</span>
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="localEmail">Email</label>
        <input
          id="localEmail"
          className="form__input"
          type="email"
          placeholder="name@engg.hku.hk"
          value={email}
          onChange={e => setEmail(e.target.value)}
          autoComplete="off"
        />
        <span className="form__hint text-muted">Optional. If set, you'll be able to register this user for SSO.</span>
        {!emailValid && <div className="text-sm" style={{ color: 'var(--color-danger)' }}>Looks like an invalid email.</div>}
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="localRole">Role</label>
        <select
          id="localRole"
          className="form__select"
          value={role}
          onChange={e => setRole(e.target.value as AppRoleT)}
        >
          <option value="USER">User</option>
          <option value="TASK_MANAGER">Task Manager</option>
          <option value="ADMIN">Administrator</option>
          <option value="AUDITOR">Auditor</option>
        </select>
        <span className="form__hint text-muted">
          <RoleTip role={role} />
        </span>
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="localTeam">Team</label>
        <input
          id="localTeam"
          className="form__input"
          placeholder="e.g. IT Admin, Accounts, Facilities"
          value={team}
          onChange={e => setTeam(e.target.value)}
        />
        <span className="form__hint text-muted">Defaults to "Unassigned" if blank.</span>
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="localTitle">Title</label>
        <input
          id="localTitle"
          className="form__input"
          placeholder="e.g. IT Team Lead, Clerk"
          value={title}
          onChange={e => setTitle(e.target.value)}
        />
      </div>
      {err && <div className="alert alert--danger" style={{ marginTop: 8 }}>{escapeHtml(err)}</div>}
      {missing.length > 0 && (
        <div className="alert alert--warning" style={{ marginTop: 8 }}>
          Still needed: <strong>{escapeHtml(missing.join(', '))}</strong>
        </div>
      )}
      <div className="btn-row" style={{ marginTop: 16 }}>
        <button className="btn" disabled={submitting} onClick={onSubmit}>
          {submitting ? 'Saving…' : 'Save'}
        </button>
        <button className="btn btn--ghost" onClick={onClose} disabled={submitting}>Cancel</button>
      </div>
    </ModalShell>
  );
}

/** Edit a LOCAL/DEMO account — display name, username, email, team
 *  (the location shown in the directory), title, role and the enabled
 *  flag. Saved to the shared directory, so the change shows up in every
 *  browser and in the overview as soon as it is saved. */
function EditLocalUserModal({
  u,
  onClose,
  onSaved
}: {
  u: AppUserT;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}) {
  const [displayName, setDisplayName] = useState(u.displayName);
  const [username, setUsername] = useState(u.username);
  const [email, setEmail] = useState(u.email ?? '');
  const [role, setRole] = useState<AppRoleT>(u.role);
  const [team, setTeam] = useState(u.team);
  const [title, setTitle] = useState(u.title);
  const [enabled, setEnabled] = useState(u.enabled !== false);
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const emailValid = !email.trim() || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const missing: string[] = [];
  if (!displayName.trim()) missing.push('Display name');
  if (!username.trim()) missing.push('Username');
  if (!emailValid) missing.push('a valid Email address');

  const onSubmit = async () => {
    if (missing.length > 0) {
      setErr(`Still needed before saving: ${missing.join(', ')}.`);
      return;
    }
    setSubmitting(true);
    setErr(null);
    try {
      await UserAdmin.updateLocalUser(u.id, {
        displayName: displayName.trim(),
        username: username.trim(),
        email: email.trim(),
        role,
        team: team.trim() || 'Unassigned',
        title: title.trim(),
        enabled
      });
      await onSaved();
    } catch (e: any) {
      setErr((e as Error)?.message || 'Failed to save');
      setSubmitting(false);
    }
  };

  return (
    <ModalShell title={`Edit user — ${u.displayName}`} onClose={onClose}>
      <div className="form__row">
        <label className="form__label" htmlFor="editDisplayName">Display name <span style={{ color: 'var(--color-danger)' }}>*</span></label>
        <input
          id="editDisplayName"
          className="form__input"
          value={displayName}
          onChange={e => setDisplayName(e.target.value)}
        />
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="editUsername">Username <span style={{ color: 'var(--color-danger)' }}>*</span></label>
        <input
          id="editUsername"
          className="form__input"
          value={username}
          onChange={e => setUsername(e.target.value)}
          autoComplete="off"
        />
        <span className="form__hint text-muted">Used for sign-in on <code>/login</code>.</span>
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="editEmail">Email</label>
        <input
          id="editEmail"
          className="form__input"
          type="email"
          value={email}
          onChange={e => setEmail(e.target.value)}
          autoComplete="off"
        />
        {!emailValid && <div className="text-sm" style={{ color: 'var(--color-danger)' }}>Looks like an invalid email.</div>}
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="editTeam">Team / Location</label>
        <input
          id="editTeam"
          className="form__input"
          placeholder="e.g. IT Admin, Accounts, Facilities"
          value={team}
          onChange={e => setTeam(e.target.value)}
        />
        <span className="form__hint text-muted">The location shown on the user record and used by the team filters.</span>
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="editTitle">Title</label>
        <input
          id="editTitle"
          className="form__input"
          value={title}
          onChange={e => setTitle(e.target.value)}
        />
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="editRole">Role</label>
        <select
          id="editRole"
          className="form__select"
          value={role}
          onChange={e => setRole(e.target.value as AppRoleT)}
        >
          <option value="USER">User</option>
          <option value="TASK_MANAGER">Task Manager</option>
          <option value="ADMIN">Administrator</option>
          <option value="AUDITOR">Auditor</option>
        </select>
        <span className="form__hint text-muted">
          <RoleTip role={role} />
        </span>
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="editEnabled">Sign-in</label>
        <select
          id="editEnabled"
          className="form__select"
          value={enabled ? 'enabled' : 'disabled'}
          onChange={e => setEnabled(e.target.value === 'enabled')}
        >
          <option value="enabled">Enabled — can sign in</option>
          <option value="disabled">Disabled — cannot sign in</option>
        </select>
      </div>
      {err && <div className="alert alert--danger" style={{ marginTop: 8 }}>{escapeHtml(err)}</div>}
      {missing.length > 0 && (
        <div className="alert alert--warning" style={{ marginTop: 8 }}>
          Still needed: <strong>{escapeHtml(missing.join(', '))}</strong>
        </div>
      )}
      <div className="text-muted text-sm" style={{ marginTop: 8 }}>
        id: <code>{u.id}</code> · source: <code>{u.source}</code>
      </div>
      <div className="btn-row" style={{ marginTop: 16 }}>
        <button className="btn" disabled={submitting} onClick={onSubmit}>
          {submitting ? 'Saving…' : 'Save changes'}
        </button>
        <button className="btn btn--ghost" onClick={onClose} disabled={submitting}>Cancel</button>
      </div>
    </ModalShell>
  );
}

function AddSsoModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => Promise<void> | void }) {
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<AppRoleT>('USER');
  const [team, setTeam] = useState('SSO');
  const [title, setTitle] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && displayName.trim().length > 0;

  const onSubmit = async () => {
    setSubmitting(true);
    setErr(null);
    try {
      await SsoUsers.create({
        email: email.trim(),
        displayName: displayName.trim(),
        role,
        team: team.trim() || 'SSO',
        title: title.trim(),
        enabled: true
      });
      await onSaved();
    } catch (e: any) {
      const msg = (e as Error)?.message || 'Failed to create';
      setErr(/409|already/i.test(msg) ? `Email "${email}" is already registered.` : msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalShell title="Add SSO user" onClose={onClose}>
      <FormFields
        displayName={displayName} setDisplayName={setDisplayName}
        role={role} setRole={setRole}
        team={team} setTeam={setTeam}
        title={title} setTitle={setTitle}
        email={email} setEmail={setEmail}
      />
      {err && <div className="alert alert--danger" style={{ marginTop: 8 }}>{escapeHtml(err)}</div>}
      <div className="btn-row" style={{ marginTop: 16 }}>
        <button className="btn" disabled={!valid || submitting} onClick={onSubmit}>
          {submitting ? 'Saving…' : 'Save'}
        </button>
        <button className="btn btn--ghost" onClick={onClose}>Cancel</button>
      </div>
    </ModalShell>
  );
}

function EditSsoModal({ u, onClose, onSaved }: { u: SsoUserView; onClose: () => void; onSaved: () => Promise<void> | void }) {
  const [displayName, setDisplayName] = useState(u.displayName);
  const [email, setEmail] = useState(u.email ?? '');
  const [role, setRole] = useState<AppRoleT>(u.role);
  const [team, setTeam] = useState(u.team);
  const [title, setTitle] = useState(u.title);
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && displayName.trim().length > 0;

  const onSubmit = async () => {
    setSubmitting(true);
    setErr(null);
    try {
      await SsoUsers.update(u.id, {
        email: email.trim(),
        displayName: displayName.trim(),
        role,
        team: team.trim() || 'SSO',
        title: title.trim()
      });
      await onSaved();
    } catch (e: any) {
      const msg = (e as Error)?.message || 'Failed to save';
      setErr(/409|already/i.test(msg) ? `Email "${email}" is already registered.` : msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalShell title={`Edit SSO user — ${u.displayName}`} onClose={onClose}>
      <FormFields
        displayName={displayName} setDisplayName={setDisplayName}
        role={role} setRole={setRole}
        team={team} setTeam={setTeam}
        title={title} setTitle={setTitle}
        email={email} setEmail={setEmail}
      />
      {err && <div className="alert alert--danger" style={{ marginTop: 8 }}>{escapeHtml(err)}</div>}
      <div className="text-muted text-sm" style={{ marginTop: 8 }}>
        Last seen: {u.oid ? <code>{escapeHtml(u.oid)}</code> : <span>(never signed in)</span>}
        {' · '}id: <code>{u.id}</code>
      </div>
      <div className="btn-row" style={{ marginTop: 16 }}>
        <button className="btn" disabled={!valid || submitting} onClick={onSubmit}>
          {submitting ? 'Saving…' : 'Save'}
        </button>
        <button className="btn btn--ghost" onClick={onClose}>Cancel</button>
      </div>
    </ModalShell>
  );
}

/** Pre-fills displayName/role/team/title from an existing LOCAL/DEMO row,
 *  asks the admin for an email, then creates an sso_users row. The local
 *  /login entry is untouched — this *adds* SSO on top, not as a replacement. */
function RegisterLocalForSsoModal({
  u,
  onClose,
  onSaved
}: {
  u: AppUserT;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<AppRoleT>(u.role);
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const valid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);

  const onSubmit = async () => {
    setSubmitting(true);
    setErr(null);
    try {
      await SsoUsers.create({
        email: email.trim(),
        displayName: u.displayName,
        username: u.username,
        role,
        team: u.team,
        title: u.title,
        enabled: u.enabled
      });
      await onSaved();
    } catch (e: any) {
      const msg = (e as Error)?.message || 'Failed to register';
      setErr(/409|already/i.test(msg) ? `Email "${email}" is already registered.` : msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalShell title={`Allow SSO for ${u.displayName}`} onClose={onClose}>
      <p className="text-muted text-sm" style={{ marginBottom: 12 }}>
        Registers <strong>{escapeHtml(u.displayName)}</strong>'s identity in the SSO allowlist so they
        can sign in via Microsoft Entra. The local /login entry remains intact —
        this adds SSO on top, not as a replacement.
      </p>
      <div className="form__row">
        <label className="form__label" htmlFor="registerSsoEmail">Email <span style={{ color: 'var(--color-danger)' }}>*</span></label>
        <input
          id="registerSsoEmail"
          className="form__input"
          type="email"
          placeholder={`${u.username}@engg.hku.hk`}
          value={email}
          onChange={e => setEmail(e.target.value)}
          autoComplete="off"
        />
        <span className="form__hint text-muted">Case-insensitive. Must match what Azure returns in the ID token.</span>
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="registerSsoRole">Role for SSO login</label>
        <select
          id="registerSsoRole"
          className="form__select"
          value={role}
          onChange={e => setRole(e.target.value as AppRoleT)}
        >
          <option value="USER">User</option>
          <option value="TASK_MANAGER">Task Manager</option>
          <option value="ADMIN">Administrator</option>
          <option value="AUDITOR">Auditor</option>
        </select>
        <span className="form__hint text-muted">
          Defaults to <code>{u.role}</code> from the local entry — change if
          you want SSO sign-in to grant a different role.
        </span>
        <span className="form__hint text-muted">
          <RoleTip role={role} />
        </span>
      </div>
      <div className="text-muted text-sm" style={{ marginTop: 8 }}>
        <div>Display name: <code>{escapeHtml(u.displayName)}</code></div>
        <div>Username: <code>{escapeHtml(u.username)}</code></div>
        <div>Team: <code>{escapeHtml(u.team)}</code></div>
        <div>Title: <code>{escapeHtml(u.title)}</code></div>
      </div>
      {err && <div className="alert alert--danger" style={{ marginTop: 8 }}>{escapeHtml(err)}</div>}
      <div className="btn-row" style={{ marginTop: 16 }}>
        <button className="btn" disabled={!valid || submitting} onClick={onSubmit}>
          {submitting ? 'Saving…' : 'Register for SSO'}
        </button>
        <button className="btn btn--ghost" onClick={onClose}>Cancel</button>
      </div>
    </ModalShell>
  );
}

function FormFields(props: {
  displayName: string; setDisplayName: (v: string) => void;
  email: string; setEmail: (v: string) => void;
  role: AppRoleT; setRole: (v: AppRoleT) => void;
  team: string; setTeam: (v: string) => void;
  title: string; setTitle: (v: string) => void;
}) {
  return (
    <>
      <div className="form__row">
        <label className="form__label" htmlFor="ssoEmail">Email <span style={{ color: 'var(--color-danger)' }}>*</span></label>
        <input
          id="ssoEmail"
          className="form__input"
          type="email"
          placeholder="admin@engg.hku.hk"
          value={props.email}
          onChange={e => props.setEmail(e.target.value)}
          autoComplete="off"
        />
        <span className="form__hint text-muted">Case-insensitive. Must match what Azure returns in the ID token.</span>
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="ssoDisplayName">Display name <span style={{ color: 'var(--color-danger)' }}>*</span></label>
        <input
          id="ssoDisplayName"
          className="form__input"
          value={props.displayName}
          onChange={e => props.setDisplayName(e.target.value)}
        />
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="ssoRole">Role</label>
        <select
          id="ssoRole"
          className="form__select"
          value={props.role}
          onChange={e => props.setRole(e.target.value as AppRoleT)}
        >
          <option value="USER">User</option>
          <option value="TASK_MANAGER">Task Manager</option>
          <option value="ADMIN">Administrator</option>
          <option value="AUDITOR">Auditor</option>
        </select>
        <span className="form__hint text-muted">
          <RoleTip role={props.role} />
        </span>
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="ssoTeam">Team</label>
        <input
          id="ssoTeam"
          className="form__input"
          value={props.team}
          onChange={e => props.setTeam(e.target.value)}
        />
      </div>
      <div className="form__row">
        <label className="form__label" htmlFor="ssoTitle">Title</label>
        <input
          id="ssoTitle"
          className="form__input"
          value={props.title}
          onChange={e => props.setTitle(e.target.value)}
        />
      </div>
    </>
  );
}

function ModalShell({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    // The backdrop deliberately does NOT close the modal: a stray click
    // outside the card used to dismiss it and throw away everything the
    // admin had typed. The ✕ and Cancel buttons are the way out.
    <div
      role="dialog"
      aria-modal="true"
      style={{
        position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.6)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000
      }}
    >
      <div
        className="card"
        style={{ width: 'min(560px, 92vw)', maxHeight: '90vh', overflow: 'auto' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
          <h2 style={{ margin: 0 }}>{escapeHtml(title)}</h2>
          <button className="btn btn--ghost btn--sm" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ============================================================================
// Role permission guide (RFQ §2(d) — User Access Management)
//
// When the admin assigns a role from the dropdown, they need to know what
// they're granting. We render two things:
//
//   1. <RoleGuidePanel> — a collapsible matrix near the toolbar that shows
//      every role's full permission list. Open by default; the admin can
//      hide it once they're familiar with the matrix.
//
//   2. <RoleTip>       — a 1-line summary under each row's role <select>
//      showing the currently granted capabilities. Updates live as the
//      admin previews a different role in the dropdown (using a stateful
//      previewRole inside the row).
// ============================================================================

/** Compact per-row hint: a 1-line summary plus the top 3 capabilities of
 *  the role. Lets the admin see "what does this grant?" without opening
 *  the full matrix panel. */
function RoleTip({ role }: { role: AppRoleT }) {
  const p = getRolePermission(role);
  const capCount = p.capabilities.length;
  return (
    <span>
      <strong>{p.audience}.</strong> {p.blurb.split('.')[0]}.{' '}
      <span className="text-muted">({capCount} capabilities)</span>
    </span>
  );
}

/** Expandable capability matrix. Rendered as a 4-column grid so each role
 *  gets a column and each row is one capability. ✓ is filled if the role
 *  has it, · otherwise. Hover the cell to see the capability label. */
function RoleGuidePanel({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <section className="card" style={{ marginBottom: 'var(--space-3)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <div>
          <h2 style={{ margin: 0 }}>Role permission guide</h2>
          <p className="text-muted text-sm" style={{ marginTop: 4, marginBottom: 0 }}>
            What each role can do across the intranet. Use this as the
            reference when assigning roles below — capabilities open the
            dropdown of each column carefully. ADMIN inherits every
            capability of TASK_MANAGER plus the admin toolkit; AUDITOR is
            read-only compliance.
          </p>
        </div>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          aria-expanded={open}
          onClick={onToggle}
        >
          {open ? 'Hide matrix' : 'Show matrix'}
        </button>
      </div>

      {open && (
        <div style={{ marginTop: 'var(--space-3)', overflowX: 'auto' }}>
          <table className="table table--compact">
            <thead>
              <tr>
                <th style={{ minWidth: 220 }}>Capability</th>
                {ROLE_PERMISSIONS.map(r => (
                  <th key={r.key} style={{ textAlign: 'center', minWidth: 96 }}>
                    <div>{r.label}</div>
                    <div className="text-muted text-sm" style={{ fontWeight: 400 }}>
                      {r.audience.split('(')[1]?.replace(')', '').trim() || r.audience}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {CAPABILITY_GROUPS.map(group => (
                <RoleGuideGroup key={group.title} group={group} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function RoleGuideGroup({ group }: { group: { title: string; items: { key: any; label: string }[] } }) {
  return (
    <>
      <tr>
        <td
          colSpan={1 + ROLE_PERMISSIONS.length}
          style={{ background: 'var(--color-surface-2, #f1f5f9)', fontWeight: 600, paddingTop: 12 }}
        >
          {group.title}
        </td>
      </tr>
      {group.items.map(item => (
        <tr key={item.key}>
          <td>{item.label}</td>
          {ROLE_PERMISSIONS.map(r => {
            const ok = roleCan(r.key, item.key);
            return (
              <td key={r.key} style={{ textAlign: 'center' }} title={item.label}>
                <span
                  aria-label={ok ? 'granted' : 'not granted'}
                  style={{
                    display: 'inline-block',
                    width: 18, height: 18, lineHeight: '18px',
                    borderRadius: 9,
                    background: ok ? 'var(--color-success, #16a34a)' : 'var(--color-surface-2, #e2e8f0)',
                    color: ok ? '#fff' : 'var(--color-text-muted, #64748b)',
                    fontSize: 11, fontWeight: 700
                  }}
                >
                  {ok ? '✓' : '·'}
                </span>
              </td>
            );
          })}
        </tr>
      ))}
    </>
  );
}