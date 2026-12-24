import { useMemo, useState, type ReactNode } from 'react';
import { Button, Field, PageHeader, SearchInput, SettingRow, Segmented, Select, Switch, Tag, Textarea, EmptyState } from '@xdev-asia/ui';
import type { ProjectsAnswer, SettingView, SettingsAnswer } from '../api-types';
import {
  displayValue, effectiveValue, fieldKind, inputText, levelAllowed, optionText, parseSettingInput, plainDescription, projectOnlyText, sameValue, settingGroups,
  type SettingLevelName
} from '../settings-form';
import { ConfirmDialog, Loaded, messageOf, notify, useApi, useLoad, type ConfirmRequest } from './common';

type Change = (view: SettingView, value: unknown) => Promise<void>;

function SettingEditor({ view, level, onChange }: { view: SettingView; level: SettingLevelName; onChange: Change }): ReactNode {
  const kind = fieldKind(view);
  const own = level === 'user' ? view.user : view.workspace;
  const initial = inputText(view, own);
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function run(value: unknown): Promise<void> {
    setBusy(true);
    setError('');
    try { await onChange(view, value); } catch (failure) { setError(messageOf(failure)); } finally { setBusy(false); }
  }
  async function save(): Promise<void> {
    const parsed = parseSettingInput(view, draft);
    if (!parsed.ok) { setError(parsed.error); return; }
    await run(parsed.value);
  }

  const fallback = inputText(view, effectiveValue(view, level));
  const id = `setting-${view.key}`;
  const dirty = draft !== initial;
  const actions = (
    <span className="app-tags">
      <Button size="sm" variant="secondary" disabled={!dirty || busy || (!draft.trim() && kind !== 'string')} busy={busy} onClick={() => { void save(); }}>Save</Button>
      {own !== undefined ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void run(null); }}>Use default</Button> : null}
    </span>
  );

  if (kind === 'boolean') {
    const effective = effectiveValue(view, level) === true;
    return (
      <span className="app-tags">
        <Switch
          id={id} hideLabel label={view.key} checked={own === undefined ? effective : own === true} disabled={busy}
          onChange={event => { void run(event.target.checked); }}
        />
        {own !== undefined ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => { void run(null); }}>Use default</Button> : null}
        {error ? <span className="app-error" role="alert">{error}</span> : null}
      </span>
    );
  }
  if (kind === 'enum') {
    return (
      <div className="app-setting-control">
        <Select
          id={id} aria-label={view.key} value={draft} onChange={event => setDraft(event.target.value)} disabled={busy}
          options={[{ value: '', label: `Default${fallback ? ` (${fallback})` : ''}` }, ...(view.enum ?? []).map(value => ({ value: optionText(value), label: optionText(value) }))]}
        />
        {actions}
        {error ? <span className="app-error" role="alert">{error}</span> : null}
      </div>
    );
  }
  if (kind === 'json') {
    return (
      <div className="app-setting-control">
        <Textarea
          id={id} label={view.key} hideLabel mono rows={4} value={draft} onChange={event => setDraft(event.target.value)} disabled={busy}
          placeholder={fallback} error={error || undefined}
        />
        {actions}
      </div>
    );
  }
  return (
    <div className="app-setting-control">
      <Field
        id={id} label={view.key} hideLabel mono={kind === 'string'} value={draft} onChange={event => setDraft(event.target.value)} disabled={busy}
        type={kind === 'string' ? 'text' : 'number'} {...(view.minimum !== undefined ? { min: view.minimum } : {})} {...(view.maximum !== undefined ? { max: view.maximum } : {})}
        placeholder={fallback} error={error || undefined}
        onKeyDown={event => { if (event.key === 'Enter' && dirty) { event.preventDefault(); void save(); } }}
      />
      {actions}
    </div>
  );
}

/** Settings at the user level and the chosen project's workspace level (spec part 3.7). */
/** `signInAgain` is `sessionTexts(userAgent).signInAgain`: the command in a browser, the app menu in the desktop app. */
export function SettingsPage({ onSignOut, signInAgain, startQuery = '', startProject = '' }: {
  onSignOut: (everywhere: boolean) => Promise<void>;
  signInAgain: string;
  /** What the settings are filtered by, and whose they are, when the daemon sent the person here. */
  startQuery?: string;
  startProject?: string;
}): ReactNode {
  const api = useApi();
  const projects = useLoad(() => api.get<ProjectsAnswer>('/api/projects'), []);
  const [project, setProject] = useState(startProject);
  const [level, setLevel] = useState<SettingLevelName>('user');
  const [query, setQuery] = useState(startQuery);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const { state, reload, set } = useLoad(
    () => api.get<SettingsAnswer>(`/api/settings${project ? `?project=${encodeURIComponent(project)}` : ''}`), [project]
  );
  const projectList = projects.state.status === 'ready' ? projects.state.data.projects.filter(item => !item.missing) : [];
  const effectiveLevel: SettingLevelName = project ? level : 'user';

  async function write(view: SettingView, value: unknown): Promise<void> {
    const answer = await api.post<{ setting: SettingView }>('/api/settings/set', {
      key: view.key, value, level: effectiveLevel, ...(effectiveLevel === 'workspace' ? { project } : {})
    });
    if (state.status === 'ready') set({ settings: state.data.settings.map(item => (item.key === view.key ? answer.setting : item)) });
    notify(value === null ? 'Setting reset to its default.' : 'Setting saved.');
  }

  /** A locked setting names a program to run, what MCP clients may do, or what leaves the computer: the page asks first. */
  const change: Change = async (view, value) => {
    if (!view.locked) return write(view, value);
    const current = effectiveLevel === 'user' ? view.user : view.workspace;
    setConfirm({
      title: `Change ${view.key}?`,
      body: (
        <>
          <p>
            This setting decides which program xDev AI starts, what MCP clients may do, or what is sent out of this computer.
            Change it only to a value you trust.
          </p>
          <p>
            Now: <code>{displayValue(current)}</code><br />
            New: <code>{value === null ? 'the default' : displayValue(value)}</code>
          </p>
        </>
      ),
      confirmLabel: 'Change setting',
      danger: true,
      run: () => write(view, value)
    });
  };

  const groups = useMemo(() => (state.status === 'ready' ? settingGroups(state.data.settings, query) : []), [state, query]);

  return (
    <>
      <PageHeader title="Settings" description="The xdevAi settings of the daemon. Workspace settings are read from the project's own files." />
      <div className="app-toolbar">
        <Segmented
          label="Level" value={effectiveLevel} onChange={value => setLevel(value as SettingLevelName)}
          options={[{ value: 'user', label: 'User' }, { value: 'workspace', label: 'Workspace' }]} disabled={!project}
        />
        <Select
          aria-label="Project" value={project} onChange={event => { setProject(event.target.value); setLevel('user'); }}
          options={[{ value: '', label: 'No project' }, ...projectList.map(item => ({ value: item.path, label: item.name }))]}
        />
        <SearchInput placeholder="Find a setting" aria-label="Find a setting" value={query} onChange={event => setQuery(event.target.value)} onClear={() => setQuery('')} />
      </div>
      {!project ? <p className="app-muted">Choose a project to set workspace values. Without one, only the user level is shown.</p> : null}
      <Loaded state={state} reload={reload} what="settings">
        {() => (groups.length ? (
          <div className="app-stack">
            {groups.map(group => (
              <section key={group.id} className="app-stack" aria-labelledby={`settings-${group.id}`}>
                <h2 id={`settings-${group.id}`} className="app-section">{group.label}</h2>
                {group.settings.map(view => {
                  const allowed = levelAllowed(view, effectiveLevel);
                  const description = plainDescription(view.description);
                  return (
                    <SettingRow
                      key={view.key} id={`row-${view.key}`}
                      label={<span className="app-mono">{view.key}</span>}
                      description={(
                        <>
                          {description}{' '}
                          <span className="app-tags">
                            {view.locked ? <Tag tone="warn">Locked: asks before it changes</Tag> : null}
                            {view.scope === 'machine' || view.scope === 'application' ? <Tag>User level only</Tag> : null}
                            {view.projectOnly ? <Tag>Project only</Tag> : null}
                            {view.projectOnly && view.user !== undefined ? <Tag tone="warn">User value ignored</Tag> : null}
                            {view.default !== undefined ? <Tag>{`Default: ${displayValue(view.default)}`}</Tag> : null}
                          </span>
                        </>
                      )}
                      control={allowed
                        // The editor starts again (draft and error) when the stored value or the level changes.
                        ? <SettingEditor key={`${effectiveLevel}:${JSON.stringify(effectiveLevel === 'user' ? view.user : view.workspace) ?? ''}`} view={view} level={effectiveLevel} onChange={change} />
                        : view.projectOnly ? <span className="app-muted">{projectOnlyText(view)}</span>
                        : <span className="app-muted">Set at the user level{view.user !== undefined && !sameValue(view.user, view.default) ? `: ${displayValue(view.user)}` : ''}.</span>}
                    />
                  );
                })}
              </section>
            ))}
          </div>
        ) : (
          <EmptyState title={query ? `No setting matches “${query}”` : 'No settings listed'} hint={query ? 'Try a shorter word.' : 'The daemon found no xdevAi settings in its package.json.'} />
        ))}
      </Loaded>
      <section className="app-stack" aria-labelledby="settings-session">
        <h2 id="settings-session" className="app-section">Session</h2>
        <SettingRow
          label="Sign out" description={`Ends this page's session. ${signInAgain}`}
          control={<Button onClick={() => { void onSignOut(false); }}>Sign out</Button>}
        />
        <SettingRow
          label="Sign out everywhere" description="Ends every session of this daemon, in every browser tab, and closes their terminal streams."
          control={(
            <Button
              variant="danger"
              onClick={() => setConfirm({
                title: 'Sign out everywhere?',
                body: <p>Every page signed in to this daemon is signed out and its terminal streams close. {signInAgain}</p>,
                confirmLabel: 'Sign out everywhere', danger: true,
                run: () => onSignOut(true)
              })}
            >Sign out everywhere</Button>
          )}
        />
      </section>
      {confirm ? <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} /> : null}
    </>
  );
}
