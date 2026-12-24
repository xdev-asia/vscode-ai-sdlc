import { useState, type ReactNode } from 'react';
import { Banner, Button, DataTable, Dialog, EmptyState, Field, IconButton, PageHeader, StatusDot, Switch, Tag } from '@xdev-asia/ui';
import type { ProjectsAnswer, PublicProject } from '../api-types';
import { ConfirmDialog, Loaded, messageOf, notify, useApi, useLoad, type ConfirmRequest } from './common';

function AddProjectDialog({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }): ReactNode {
  const api = useApi();
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function add(): Promise<void> {
    if (!path.trim()) { setError('Enter the absolute path of a folder or a .code-workspace file.'); return; }
    setBusy(true);
    setError('');
    try {
      await api.post('/api/projects/add', { path: path.trim() });
      notify('Project added.');
      onAdded();
      onClose();
    } catch (failure) {
      setError(messageOf(failure));
      setBusy(false);
    }
  }
  return (
    <Dialog modal title="Add a project" confirmLabel="Add project" busy={busy} onConfirm={() => { void add(); }} onCancel={onClose}>
      <form onSubmit={event => { event.preventDefault(); void add(); }}>
        <Field
          label="Path" mono autoFocus value={path} onChange={event => setPath(event.target.value)} error={error || undefined}
          hint="The absolute path of a folder, or of a .code-workspace file for several folders." placeholder="C:\work\app or /home/me/app"
        />
      </form>
    </Dialog>
  );
}

function trustBody(project: PublicProject): ReactNode {
  const where = project.kind === 'workspace' && project.folders.length ? `its folders (${project.folders.join(', ')})` : 'this folder';
  return project.trusted ? (
    <p>
      {project.name} goes back to untrusted. What Squad runs there now is stopped, Squad and workspace commands are refused again for {where}, its MCP server stops,
      and a terminal can no longer open there with bypass permissions.
    </p>
  ) : (
    <>
      <p>
        Trusting {project.name} lets xDev AI run what the project asks for in {where}: Squad&apos;s workers with the project&apos;s own settings and git hooks, checks and workspace commands, its MCP server, and
        terminals that open with bypass permissions, where a CLI changes files and runs commands without asking first.
      </p>
      <p>Trust a folder only when you know what is in it, as you would before running its scripts.</p>
    </>
  );
}

export function ProjectsPage(): ReactNode {
  const api = useApi();
  const { state, reload } = useLoad(() => api.get<ProjectsAnswer>('/api/projects'), []);
  const [adding, setAdding] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  function askTrust(project: PublicProject): void {
    const trust = !project.trusted;
    setConfirm({
      title: trust ? `Trust ${project.name}?` : `Stop trusting ${project.name}?`,
      body: trustBody(project),
      confirmLabel: trust ? 'Trust project' : 'Stop trusting',
      danger: trust,
      async run() {
        // A workspace sends the folders the confirm listed: the daemon refuses (409) when the file lists others by then.
        try {
          await api.post('/api/projects/trust', { path: project.path, trusted: trust, ...(trust && project.kind === 'workspace' ? { folders: project.folders } : {}) });
        } catch (failure) {
          reload(); // a refused trust (the folders changed) shows the list as it is now, so the next confirm lists what the file holds
          throw failure;
        }
        notify(trust ? 'Project trusted.' : 'Project is untrusted again.');
        reload();
      }
    });
  }

  function askRemove(project: PublicProject): void {
    setConfirm({
      title: `Remove ${project.name}?`,
      body: (
        <p>
          xDev AI forgets {project.name}. Its folder and files are not touched. The trust given to this project's own folders is withdrawn
          too, so a project added again later starts untrusted; a parent folder trusted on its own stays trusted.
        </p>
      ),
      confirmLabel: 'Remove project',
      danger: true,
      async run() {
        // The daemon drops the project's own trust entries as part of the remove.
        await api.post('/api/projects/remove', { path: project.path });
        notify('Project removed.');
        reload();
      }
    });
  }

  return (
    <>
      <PageHeader
        title="Projects"
        description="The folders terminals open in. A project is untrusted until you trust it."
        actions={<Button variant="primary" icon="plus" onClick={() => setAdding(true)}>Add project</Button>}
      />
      <Loaded state={state} reload={reload} what="projects">
        {({ projects, warnings }) => (
          <div className="app-stack">
            {warnings.map(warning => (
              <Banner key={warning.paths.join('|')} tone="warn" title="Two projects lead to the same folder">
                {warning.message}
              </Banner>
            ))}
            <DataTable<PublicProject>
              caption="Projects"
              rows={projects}
              rowKey={project => project.path}
              empty={(
                <EmptyState
                  size="center" icon="folder" title="No projects yet"
                  hint="Add a folder, or a .code-workspace file, to open terminals in it."
                  actions={<Button variant="primary" icon="plus" onClick={() => setAdding(true)}>Add project</Button>}
                />
              )}
              columns={[
                {
                  key: 'name', header: 'Project', label: 'Project',
                  cell: project => (
                    <div className="app-cell">
                      <span className="app-strong">{project.name}</span>
                      <span className="app-muted app-mono app-path">{project.path}</span>
                    </div>
                  )
                },
                {
                  key: 'kind', header: 'Kind', label: 'Kind', hideNarrow: true,
                  cell: project => (
                    <span className="app-tags">
                      <Tag>{project.kind === 'workspace' ? 'Workspace' : 'Folder'}</Tag>
                      {project.missing ? <Tag tone="warn">Missing</Tag> : null}
                    </span>
                  )
                },
                {
                  key: 'trust', header: 'Trust', label: 'Trust', width: 'min',
                  cell: project => (
                    <span className="app-tags">
                      <Switch hideLabel label={`Trust ${project.name}`} checked={project.trusted} disabled={project.missing} onChange={() => askTrust(project)} />
                      <StatusDot tone={project.trusted ? 'ok' : 'neutral'} label={project.trusted ? 'Trusted' : 'Not trusted'} />
                    </span>
                  )
                },
                {
                  key: 'actions', header: <span className="x-sr-only">Actions</span>, label: 'Actions', width: 'min', align: 'end', sticky: 'end',
                  cell: project => <IconButton icon="trash" tone="danger" label={`Remove ${project.name}`} onClick={() => askRemove(project)} />
                }
              ]}
            />
          </div>
        )}
      </Loaded>
      {adding ? <AddProjectDialog onClose={() => setAdding(false)} onAdded={reload} /> : null}
      {confirm ? <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} /> : null}
    </>
  );
}
