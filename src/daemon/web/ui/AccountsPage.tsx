import { useMemo, useState, type ReactNode } from 'react';
import { Banner, Button, DataTable, Dialog, EmptyState, Field, IconButton, Meter, PageHeader, Segmented, Select, Tag } from '@xdev-asia/ui';
import { providers, type AccountsAnswer, type LaunchAction, type OpenAnswer, type Provider, type ProjectsAnswer, type PublicAccount, type PublicProject } from '../api-types';
import { quotaBars } from '../quota';
import { ConfirmDialog, Loaded, messageOf, notify, useApi, useLoad, type ConfirmRequest } from './common';

const providerName = (id: string): string => providers.find(provider => provider.id === id)?.name ?? id;

function Quota({ account }: { account: PublicAccount }): ReactNode {
  if (account.provider !== 'claude') return <span className="app-muted">Quota is shown for Claude Code accounts.</span>;
  const view = quotaBars(account.quota, Date.now());
  if (view.state === 'signedOut') return <span className="app-muted">Signed out. Use Sign in to read the quota.</span>;
  if (view.state === 'unavailable') return <span className="app-muted">The quota is not available now.</span>;
  if (view.state === 'none') return <span className="app-muted">No quota reading yet.</span>;
  return (
    <div className="app-meters">
      {view.bars.map(bar => (
        <div key={bar.label} className="app-meter">
          <Meter label={bar.label} value={bar.used} tone={bar.tone} fill valueText={bar.valueText} />
          {bar.reset ? <span className="app-muted app-small">{bar.reset}</span> : null}
        </div>
      ))}
    </div>
  );
}

function AddAccountDialog({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }): ReactNode {
  const api = useApi();
  const [provider, setProvider] = useState<Provider>('claude');
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function add(): Promise<void> {
    if (!name.trim()) { setError('Give the account a name of 1 to 80 characters.'); return; }
    setBusy(true);
    setError('');
    try {
      await api.post('/api/accounts/add', { provider, name: name.trim() });
      notify('Account added. Use Sign in to log in with it.');
      onAdded();
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
    }
  }
  return (
    <Dialog modal title="Add an account" confirmLabel="Add account" busy={busy} onConfirm={() => { void add(); }} onCancel={onClose}>
      <form className="app-stack" onSubmit={event => { event.preventDefault(); void add(); }}>
        <Select label="Provider" value={provider} onChange={event => setProvider(event.target.value as Provider)} options={providers.map(item => ({ value: item.id, label: item.name }))} />
        <Field label="Name" autoFocus maxLength={80} value={name} onChange={event => setName(event.target.value)} error={error || undefined} hint="For example Work or Personal." />
      </form>
    </Dialog>
  );
}

function RenameDialog({ account, onClose, onRenamed }: { account: PublicAccount; onClose: () => void; onRenamed: () => void }): ReactNode {
  const api = useApi();
  const [name, setName] = useState(account.name);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function rename(): Promise<void> {
    if (!name.trim()) { setError('Give the account a name of 1 to 80 characters.'); return; }
    setBusy(true);
    setError('');
    try {
      await api.post('/api/accounts/rename', { account: account.id, name: name.trim() });
      notify('Account renamed.');
      onRenamed();
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
    }
  }
  return (
    <Dialog modal title={`Rename ${account.name}`} confirmLabel="Rename" confirmDisabled={name.trim() === account.name} busy={busy} onConfirm={() => { void rename(); }} onCancel={onClose}>
      <form onSubmit={event => { event.preventDefault(); void rename(); }}>
        <Field label="Name" autoFocus maxLength={80} value={name} onChange={event => setName(event.target.value)} error={error || undefined} />
      </form>
    </Dialog>
  );
}

const actionOptions: Array<{ value: LaunchAction; label: string }> = [
  { value: 'open', label: 'Open' },
  { value: 'bypass', label: 'Bypass permissions' },
  { value: 'signIn', label: 'Sign in' }
];

/** Opens a terminal of an account in a project's folder: open, bypass (asks once more), or sign in. */
function OpenTerminalDialog({ account, projects, onClose, onOpened }: { account: PublicAccount; projects: PublicProject[]; onClose: () => void; onOpened: (terminal: string) => void }): ReactNode {
  const api = useApi();
  const usable = projects.filter(project => !project.missing && project.folders.length > 0);
  const [action, setAction] = useState<LaunchAction>('open');
  const [projectPath, setProjectPath] = useState(usable[0]?.path ?? '');
  const project = usable.find(item => item.path === projectPath);
  const [folderChoice, setFolderChoice] = useState('');
  const [typed, setTyped] = useState('');
  const [step, setStep] = useState<'form' | 'bypass'>('form');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const folder = project ? (project.folders.includes(folderChoice) ? folderChoice : project.folders[0]) : typed.trim();
  const needsFolder = action !== 'signIn';
  const blocked = action === 'bypass' && !!project && !project.trusted;
  const cli = providerName(account.provider);

  async function open(): Promise<void> {
    setBusy(true);
    setError('');
    try {
      const answer = await api.post<OpenAnswer>('/api/accounts/open', {
        account: account.id, action, ...(folder ? { cwd: folder } : {}), ...(project ? { project: project.path } : {})
      });
      notify(action === 'signIn' ? 'Sign-in terminal opened.' : 'Terminal opened.');
      onOpened(answer.terminal.id);
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
      setStep('form');
    }
  }

  function submit(): void {
    if (needsFolder && !folder) { setError('Choose a project, or type the absolute path of a folder.'); return; }
    setError('');
    if (action === 'bypass') setStep('bypass');
    else void open();
  }

  if (step === 'bypass') {
    return (
      <Dialog
        modal alert tone="danger" title={`Open a bypass session in ${folder}?`} confirmLabel="Open bypass session"
        busy={busy} onConfirm={() => { void open(); }} onCancel={() => setStep('form')} cancelLabel="Back"
      >
        <p>
          {cli} will change files and run commands in this folder without asking you first, as {account.name}. Open it only in a folder you trust.
        </p>
      </Dialog>
    );
  }

  return (
    <Dialog
      modal title={`Open a terminal with ${account.name}`} description={cli}
      confirmLabel={action === 'signIn' ? 'Sign in' : action === 'bypass' ? 'Continue' : 'Open terminal'}
      confirmDisabled={blocked} busy={busy} onConfirm={submit} onCancel={onClose}
    >
      <form className="app-stack" onSubmit={event => { event.preventDefault(); submit(); }}>
        <Segmented label="What to start" options={actionOptions} value={action} onChange={value => { setAction(value as LaunchAction); setError(''); }} />
        {usable.length ? (
          <Select
            label="Project" value={projectPath} onChange={event => { setProjectPath(event.target.value); setFolderChoice(''); }}
            options={[...usable.map(item => ({ value: item.path, label: item.name })), { value: '', label: 'No project, type a folder' }]}
          />
        ) : null}
        {project && project.folders.length > 1 ? (
          <Select label="Folder" value={folder} onChange={event => setFolderChoice(event.target.value)} options={project.folders.map(item => ({ value: item, label: item }))} />
        ) : null}
        {project && project.folders.length === 1 ? <p className="app-muted app-mono app-path">{project.folders[0]}</p> : null}
        {!project ? (
          <Field
            label="Folder" mono value={typed} onChange={event => setTyped(event.target.value)} placeholder="C:\work\app or /home/me/app"
            hint={action === 'signIn' ? 'Leave empty to sign in from your home folder.' : 'The absolute path of an existing folder.'}
          />
        ) : null}
        {action === 'bypass' ? (
          <Banner tone={blocked ? 'danger' : 'warn'} title={blocked ? 'This project is not trusted' : 'The CLI will not ask before it acts'}>
            {blocked ? 'Trust it on the Projects page first. A bypass session opens only in a trusted folder.' : 'You are asked once more before it opens.'}
          </Banner>
        ) : null}
        {error ? <Banner tone="danger" title="The terminal did not open">{error}</Banner> : null}
      </form>
    </Dialog>
  );
}

export function AccountsPage({ onOpened, startAdding = false }: { onOpened: (terminal: string) => void; startAdding?: boolean }): ReactNode {
  const api = useApi();
  const { state, reload } = useLoad(() => api.get<AccountsAnswer>('/api/accounts'), []);
  const projects = useLoad(() => api.get<ProjectsAnswer>('/api/projects'), []);
  const [adding, setAdding] = useState(startAdding);
  const [renaming, setRenaming] = useState<PublicAccount | null>(null);
  const [opening, setOpening] = useState<PublicAccount | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const projectList = useMemo(() => (projects.state.status === 'ready' ? projects.state.data.projects : []), [projects.state]);

  function askRemove(account: PublicAccount): void {
    setConfirm({
      title: `Remove ${account.name}?`,
      body: (
        <p>
          This closes the terminals that use {account.name} and deletes its folder. The sign-in and the history the CLI keeps there are gone, and this cannot be undone.
        </p>
      ),
      confirmLabel: 'Remove account',
      danger: true,
      async run() {
        await api.post('/api/accounts/remove', { account: account.id });
        notify('Account removed.');
        reload();
      }
    });
  }

  return (
    <>
      <PageHeader
        title="Accounts"
        description="The accounts the CLIs sign in with, and how much of each Claude quota is used."
        actions={<Button variant="primary" icon="plus" onClick={() => setAdding(true)}>Add account</Button>}
      />
      <Loaded state={state} reload={reload} what="accounts">
        {({ accounts }) => (
          <div className="app-stack">
            {providers.map(provider => {
              const rows = accounts.filter(account => account.provider === provider.id);
              return (
                <section key={provider.id} className="app-stack" aria-labelledby={`accounts-${provider.id}`}>
                  <h2 id={`accounts-${provider.id}`} className="app-section">{provider.name}</h2>
                  {provider.note ? <p className="app-muted">{provider.note}</p> : null}
                  <DataTable<PublicAccount>
                    caption={`${provider.name} accounts`}
                    rows={rows}
                    rowKey={account => account.id}
                    empty={<EmptyState title={`No ${provider.name} accounts yet`} hint="Add one, then sign in with it." />}
                    columns={[
                      {
                        key: 'name', header: 'Account', label: 'Account',
                        cell: account => (
                          <div className="app-cell">
                            <span className="app-strong">{account.name}</span>
                            <span className="app-tags">
                              {account.quota?.plan ? <Tag>{account.quota.plan}</Tag> : null}
                              {account.disabled ? <Tag tone="warn">Disabled</Tag> : null}
                            </span>
                          </div>
                        )
                      },
                      { key: 'quota', header: 'Quota', label: 'Quota', cell: account => <Quota account={account} /> },
                      {
                        key: 'used', header: 'Last used', label: 'Last used', hideNarrow: true,
                        cell: account => <span className="app-muted">{account.lastUsedAt ? new Date(account.lastUsedAt).toLocaleString() : 'Never'}</span>
                      },
                      {
                        key: 'actions', header: <span className="x-sr-only">Actions</span>, label: 'Actions', width: 'min', align: 'end', sticky: 'end',
                        cell: account => (
                          <span className="app-tags">
                            <Button size="sm" icon="terminal" onClick={() => setOpening(account)}>Open terminal</Button>
                            <IconButton icon="edit" label={`Rename ${account.name}`} onClick={() => setRenaming(account)} />
                            <IconButton icon="trash" tone="danger" label={`Remove ${account.name}`} onClick={() => askRemove(account)} />
                          </span>
                        )
                      }
                    ]}
                  />
                </section>
              );
            })}
          </div>
        )}
      </Loaded>
      {adding ? <AddAccountDialog onClose={() => setAdding(false)} onAdded={reload} /> : null}
      {renaming ? <RenameDialog account={renaming} onClose={() => setRenaming(null)} onRenamed={reload} /> : null}
      {opening ? <OpenTerminalDialog account={opening} projects={projectList} onClose={() => setOpening(null)} onOpened={onOpened} /> : null}
      {confirm ? <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} /> : null}
    </>
  );
}
