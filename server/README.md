# xDev AI operations web

One site where a team sees the work of every member's xDev AI: runs that are open or wait for a person, the log of a task while it works, the SDLC stage of each workflow, cost by role, model, effort, member and project, account quotas, and the audit log. It also keeps the project's skills, Squad memory and shared artifacts, and brings them to every member's machine. On a phone it installs as an app and notifies a member when something waits for them (below).

The site says yes only to what a member's computer offers, and only when that member turned on approvals from the web at that computer (below). The computer checks the yes again and carries it out, as its own buttons in VS Code would. Answering a worker, rejecting a plan, and asking for changes stay in VS Code and MCP, on the machine of the run's owner.

It is one Node.js program without dependencies. It is not part of the extension package: run it from a clone of this repository.

## Try it with sample data

```sh
node server/demo.cjs
```

Open `http://127.0.0.1:8788` and sign in as `admin`, `linh`, `khoa` or `guest` with the password it prints. The data lives in a temporary folder that is removed when you stop it. One sample step keeps working, so **Giám sát** shows a log that moves. In **Giá trị**, choose `shop-api` to see its changes against a sample baseline.

## Run it

```sh
node server/ops-server.cjs --host 0.0.0.0 --port 8787 --data /var/lib/xdev-ops
```

Needs Node.js 20 or newer.

| Option | Environment | Default | Meaning |
| --- | --- | --- | --- |
| `--port` | `XDEV_OPS_PORT` | `8787` | Port to listen on. |
| `--host` | `XDEV_OPS_HOST` | `127.0.0.1` | Address to listen on. The default accepts this machine only. |
| `--data` | `XDEV_OPS_DATA` | `ops-data` | Folder for everything the server keeps. |
| `--cert`, `--key` | | | Certificate and key files, to serve HTTPS itself. |
| `--trust-proxy` | | off | Set it when a reverse proxy in front adds HTTPS. The server then reads the client address, host and protocol from `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto`, and marks the session cookie `Secure` when the protocol is `https`. Use it only behind a proxy that sets these headers itself. |
| `--push-subject` | `XDEV_OPS_PUSH_SUBJECT` | `https://github.com/xdev-asia/vscode-ai-sdlc` | Who sends the push notifications, as the push services are told: a `mailto:` address or an `https` address. Set it to the team's address. |
| `--oidc-issuer` | `XDEV_OPS_OIDC_ISSUER` | off | Turns on sign-in with the company's provider. The issuer exactly as the provider writes it in its tokens, such as `https://id.xdev.asia/realms/xdev`. The next three are then needed too; without one the server does not start and names the missing option. |
| `--oidc-client-id` | `XDEV_OPS_OIDC_CLIENT_ID` | | The client id registered at the provider, such as `xdev-ops`. |
| `--oidc-client-secret-file` | `XDEV_OPS_OIDC_CLIENT_SECRET_FILE` | | A file that holds the client secret, such as a Kubernetes Secret mounted as a file. `XDEV_OPS_OIDC_CLIENT_SECRET` holds the secret itself where a file is awkward; the file wins when both are set. There is no flag for the secret: a flag shows in the process list. |
| `--public-url` | `XDEV_OPS_PUBLIC_URL` | | The address people open, such as `https://ops.dev.xdev.asia`, at the root of its host. The redirect URI is `<public-url>/auth/callback`. |
| `--oidc-scopes` | `XDEV_OPS_OIDC_SCOPES` | `openid email profile` | `openid` is added when it is missing. |
| `--break-glass` | `XDEV_OPS_BREAK_GLASS=1` | off | Owners whose account is linked may sign in with their password until the next restart (see below). |

Passwords, session cookies and machine tokens travel in every request. Outside a network you trust, use HTTPS: `--cert` and `--key`, or a reverse proxy with `--trust-proxy`. Serve the site at the root of its host name (`https://ops.example.com`), not under a path.

### On Kubernetes

`server/kustomization.yaml` runs the server on the stock `node:22-alpine` image, with the server's files in two ConfigMaps, the data on a 5 Gi volume, and a Traefik `IngressRoute`. No image is built.

1. In `server/deploy/k8s.yaml`, replace `ops.example.com` in the `IngressRoute` with your host name. TLS comes from Traefik's default certificate. With another ingress controller, replace the `IngressRoute` with your own route to the service `xdev-ops`, port 80.
2. `kubectl apply -k server`
3. Read the setup code from the pod: `kubectl -n xdev-ops logs deploy/xdev-ops`

Applying again after a change to the server's files starts a new pod with them. Signed-in users sign in again; the data and the machine tokens stay. Keep it at one replica: the server holds its data in files and its sessions in memory.

To sign in with the company's provider on the cluster, make the optional ConfigMap `xdev-ops-oidc` (`XDEV_OPS_OIDC_ISSUER`, `XDEV_OPS_OIDC_CLIENT_ID`, `XDEV_OPS_PUBLIC_URL`, `XDEV_OPS_OIDC_CLIENT_SECRET_FILE=/secrets/oidc/client-secret`) and the optional Secret `xdev-ops-oidc` (key `client-secret`, mounted read-only at `/secrets/oidc`) by hand in `xdev-ops`; `server/deploy/k8s.yaml` shows the commands. Without them the server runs as before. The pod must reach the provider over HTTPS; a provider whose certificate comes from a private authority is trusted through `NODE_EXTRA_CA_CERTS`, never by turning checks off. `server/deploy/keycloak.yaml` is a proposed Keycloak for a trial (its own namespace, database, and NetworkPolicies); it is not in the kustomization, and the reviewer approves its deploy.

The PNG icons go into the ConfigMap's `binaryData`; kustomize does that for a file that is not UTF-8, and the pod gets the same bytes. For push notifications, the pod must reach the push services over HTTPS (port 443): `fcm.googleapis.com`, `*.push.services.mozilla.com`, `*.push.apple.com`, and `*.notify.windows.com`. `server/deploy/k8s.yaml` has no network policy that stops it; a policy or a firewall of the cluster may.

### First admin

A server without accounts prints a setup code when it starts. Open the site, type the code, and create the admin account. The code works once.

A forgotten password is reset on the server:

```sh
node server/ops-server.cjs --data /var/lib/xdev-ops reset-password admin
```

### Back up and restore

```sh
node server/ops-server.cjs backup /backups/xdev-ops-2026-12-23.tar.gz --data /var/lib/xdev-ops
node server/ops-server.cjs restore /backups/xdev-ops-2026-12-23.tar.gz --data /var/lib/xdev-ops-new
```

- **`backup`** writes one file with everything in the data folder. The server may run meanwhile. It never writes over a file, so give each backup its own name. When and where it runs is up to you, for example a daily `cron` job and a copy on another computer.
- **Keep the file as safe as the server.** It holds all of the team's data, the hashes of passwords and machine tokens, and the key that signs pushes. It is made with mode `0600`.
- **`restore`** checks the whole file first and then fills a data folder that has no records. A file that is cut, changed, or not a backup changes nothing, and a folder that is in use is refused. Stop the old server, restore into a new folder, and start the server with `--data` on that folder. People sign in again; machines go on with their tokens.
- What the team changed after the backup comes back from the machines: the library is filled from them, and each run they still have is sent again. An item that was deleted after the backup comes back too. The restored library carries a mark, so a machine that was away for days also sees that the server went back, and deletes nothing. A folder that you copy back by hand has no such mark: use the command.
- A backup and a restore take files of at most 1 GiB, and 64 GiB in all. A backup that would hold more is not made, and the message names the file.
- A backup of a running server can be a second behind for the records.
- On Kubernetes, run it in the pod and copy the file out: `kubectl -n xdev-ops exec deploy/xdev-ops -- node /app/ops-server.cjs backup /data/backup-2026-12-23.tar.gz --data /data`, then `kubectl cp`. Remove the file from the volume afterwards; a backup does not hold the backups beside it.
- To restore on Kubernetes, use a new folder on the same volume, because the folder of a server that has started is refused: `kubectl cp` the file to `/data/backup.tar.gz` in the pod, run `node /app/ops-server.cjs restore /data/backup.tar.gz --data /data/restored` in it, change `--data /data` in `server/deploy/k8s.yaml` to `--data /data/restored`, and apply. The pod starts again with the restored data.

### Sign in with the company's provider

With `--oidc-issuer` set (above), the sign-in page shows **Đăng nhập bằng tài khoản công ty**, and people sign in through an OpenID Connect provider such as Keycloak. The server uses the authorization code flow with PKCE, checks the ID token's signature (RS256, PS256 or ES256, keys only from the provider's published set), issuer, audience, nonce and times, and keeps only the identity. The issuer and the public URL must be `https`, except on a loopback host for a try on one computer. With an `https` public URL the cookies are `__Host-xdev_ops` and `__Host-xdev_ops_login`, which a neighbouring site under the same domain cannot set. Without these options sign-in works as before.

- **Register the client** at the provider as a confidential client with the standard flow only, PKCE method `S256`, and exactly one valid redirect URI: `<public-url>/auth/callback`. Give it the scopes `email` and `profile`.
- **Sign-out** is local. The company account stays signed in in the browser, and the page says so. A person disabled at the provider keeps this site until their session ends (24 hours at most, 12 idle hours), unless an owner locks the identity or an Admin locks the account here.
- **The first owner** is still made with the setup code; a sign-in makes no account until an owner exists.

#### The waiting list and locks

- A person who signs in for the first time has no workspace: the page says **Đang chờ Admin**, and opens by itself within 30 seconds of an Admin adding them. A waiting account may only read its own session and sign out.
- **Quản trị** shows every Admin the card **Chờ Admin · n**, for the whole server: name, the email the provider gave and whether it is verified, first and last sign-in. **Thêm vào workspace** adds the person with a role; **Xoá** removes the entry, and it returns at the next sign-in. A waiting account unused for 90 days is removed, and at most 500 wait.
- **Linking an account made in advance.** An Admin types the email in **Thêm người dùng** (or sets it on an existing account). The person's first sign-in with that email, when the provider says it is verified and it is plain ASCII, links the account: it keeps its username, machines, runs, phones and decisions. After that the account is found by the provider's identity, so a changed email at the provider changes nothing. An email that is not verified, or not ASCII, links nothing and the person waits.
- **Owners only:** **Là tài khoản…** on a waiting row moves that identity onto an existing account that has none; **Bỏ liên kết** removes an identity and ends the account's sessions; **Khoá danh tính** puts an identity on the lock list, which holds even after its account is deleted, and **Mở khoá danh tính** takes it off. An owner is never linked by email or by hand: an owner links their own identity from a password session with **Liên kết tài khoản công ty**.
- A new account's username is made from `preferred_username`, else the email, else the name. A name that an account has, that a deleted account had, or that is in the stored data is skipped, so a new person does not see the projects of someone who left. An Admin reuses a deleted name only after confirming it.

#### Passwords and break-glass

- Accounts that are not owners' have no way in by password; the answer to a correct password is the same 401 as to a wrong one. An Admin cannot set a Member's password, and linking deletes the stored hash.
- An owner whose account is not linked yet signs in with the password, as before.
- An owner whose account is linked signs in with the password only while **break-glass** is open: after a start with `--break-glass` (until the next restart), or for 15 minutes after the provider's discovery or keys could not be fetched. The sign-in page then shows the owners' form at once; otherwise **Chủ máy chủ** shows it with a note.
- Every owner password sign-in, and every opening of break-glass, is a security entry and a push to every owner's phones, which owners cannot turn off. When break-glass opens because the provider failed, it is recorded and pushed when a linked owner tries their correct password (the server asks the provider again then, at most every 30 seconds); a wrong password never makes it ask.
- **Turning break-glass on at the cluster:** add `XDEV_OPS_BREAK_GLASS: "1"` to the ConfigMap `xdev-ops-oidc` and run `kubectl -n xdev-ops rollout restart deploy/xdev-ops`. It stays on across every restart until you remove that key and restart again, so remove it once the provider is back. A start with it is recorded and pushed to every owner.
- Five wrong passwords for one owner still lock that name for 15 minutes; a restart clears the counters.
- A forgotten owner password is reset with `reset-password`, and the server restarted at once: the running server holds `users.json` in memory and would write over the reset. On the cluster: `kubectl -n xdev-ops exec deploy/xdev-ops -- node /app/ops-server.cjs --data /data reset-password <name>`, then `kubectl -n xdev-ops rollout restart deploy/xdev-ops`. `reset-password` refuses an account that is not an owner's when OIDC is on.

#### Re-checking before a merge, push or deploy

A session opened at the provider carries the time of that sign-in. A merge, a push or a deploy needs it to be less than 10 minutes old; otherwise the dialog shows a link that sends the person to the provider to sign in again, and comes back to the same offer. It has no password field. The new sign-in must be the same person's.

#### The record (Truy cập)

The server records who read what, and every security event, with or without company sign-in. **Truy cập** (next to **Audit**) lists it with the filters period, kind (**Tất cả**, **Đọc**, **Bảo mật**), person, **Việc** (what was read or changed), and project; **Tải thêm** loads older entries. Entries show text only.

- **Reads:** a stage document, an artifact, a run's log, the skills of the library, a stage draft, a value export, and what a machine fetches from the library. A repeat read of one object within an hour is one entry with a `count`. The record says who received the content, not who read it on screen. `/api/state` is not recorded.
- **Security entries:** sign-ins (also failed ones, merged per address per minute), sign-outs, re-checks, password changes, setup, accounts, the waiting list, links, locks, machines, workspaces, projects, erased versions of the library, and break-glass.
- **Who sees it**, in the open workspace: an Admin sees every read of the workspace and the security entries of people who were in it; a Lead the reads of their projects and the same security entries, those about erased versions for their projects only; a Member their own reads; a Viewer nothing. An owner sees every workspace and the entries that have none (waiting people, failed sign-ins and their reasons).
- Entries made without a session are capped at 2 MB a day, and reads at 50 MB a day; above a cap one `dropped` entry with the count is written. Changes of accounts by a signed-in person are never dropped.
- **It is not signed:** someone who takes over the server can change the files. Read `GET /api/access` and **Truy cập** with that in mind.

### Workspaces

A workspace is one team: its own people with their roles, machines, projects, and a library that all of its projects share. The page works in one workspace at a time; the box at the top switches between those you are in.

- The server starts with one workspace. Whoever made the first admin account owns the server: an owner is Admin in every workspace, makes a workspace with **Tạo workspace** in **Quản trị**, and removes one that has no machines and no projects left.
- An Admin of a workspace adds people, sets roles, revokes machines, removes projects, and renames the workspace. It sees nothing of another workspace.
- A role is per workspace: **Mời người đã có tài khoản** lets a person who has an account join with a role of its own here, with the same password. For such an account, an Admin here changes the role and the projects; the name, the password, and locking it are for an owner of the server.
- A machine sends into the workspace it was let into, and a project belongs to the workspace whose machine sent it first. The same repository cannot be sent into two workspaces.
- Data from a server before workspaces opens as one workspace named `Workspace`, and the admins of then own the server. Rename it in **Quản trị**.

### Add the team

In **Quản trị**, with the workspace open:

1. **Thêm người dùng** for each member, with a role.
2. Machines need nothing from the admin: a member connects a computer by signing in with the browser (below). **Cấp token cho máy** is for a computer that cannot open a browser on the site; its token is shown once. Every machine is listed here with its owner, and **Thu hồi** ends what it may send.

| Role | Sees |
| --- | --- |
| Admin | Everything in the workspace, and manages its users, machines, and projects. |
| Lead | Every figure of the projects it is given (all by default). Keeps the library the workspace shares. |
| Member | The projects its own machines send, and projects an admin adds. Teammates' runs in those projects, but only its own accounts and audit entries. |
| Viewer | Overview, cost, and value with the baseline. No logs, stage documents, artifact content, or skill instructions. |

### Connect a machine

On the member's computer, in VS Code with the project open, run **xDev AI: Connect Operations Web**:

1. Paste the address of the site and choose **Sign in with the browser**.
2. The site opens. Sign in with your own account, check that the code on the page is the code VS Code shows, and press **Cho phép**. The site hands the machine its token once; it is kept in VS Code secret storage, bound to that address. Admins, Leads, and Members can allow a machine; a Viewer cannot. What the machine sends is shown under the name of the person who allowed it. A person in several workspaces chooses on that page which one the machine sends into; VS Code names it before you confirm.
3. Choose what else the project sends: the live log of working steps, the stage documents, the team library, and approvals from the web with the kinds this computer takes.
4. Read what will be sent and confirm.

With several folders in the workspace, the machine also asks which of them to send. Each one is its own project here, so roles and baselines can differ between them. **Folders…** in the section **Team** of Squad changes the choice later; what was sent before stays where it is. Several windows of one computer can send the same project: each says by a random id which workspace it is, so the site keeps their runs, offers and approvals apart. That needs this version on the server and on the machine; an older one compares by machine and project, and two windows with one repository then take each other's runs for removed.

A request to connect waits ten minutes. Allow one only when you started it yourself: a machine that is let in sends data under your name and can read the team library. **Paste a machine token** in step 1 uses a token an admin issued instead.

A change in a run or the workflow is sent within a second, and the log of a working step every two seconds. The site tells open pages at once over one long-lived request per page (server-sent events); a proxy in front of it must not buffer responses. A page that cannot listen asks again every few seconds.

Each project is agreed to by itself. Settings in `.vscode/settings.json` alone send nothing: without the token and the confirmation on that computer, the extension stays quiet. The same holds for the four extras: a setting that a teammate commits does not turn one on for a computer whose user did not pick it when connecting, and a kind of approval counts only when it was picked there too. **xDev AI: Disconnect Operations Web** stops sending.

| Setting | Default | Meaning |
| --- | --- | --- |
| `xdevAi.observe.enabled` | `false` | Send this project. |
| `xdevAi.observe.url` | | Address of the site. |
| `xdevAi.observe.intervalSeconds` | `60` | Seconds between sends while nothing in the runs changes (quotas and audit). An unchanged picture is sent every five minutes. |
| `xdevAi.observe.activity` | `false` | Also send the live log of working steps, every two seconds while a step works. |
| `xdevAi.observe.documents` | `false` | Also send the approved result of each workflow stage, the SDLC report, and the evidence file. |
| `xdevAi.observe.library` | `false` | Keep skills, Squad memory and shared artifacts in step with the site. |
| `xdevAi.observe.approvals` | `false` | Take a yes from the site for what this computer offers. |
| `xdevAi.observe.approvalKinds` | `["plan", "step", "stage"]` | What the site may say yes to here: `plan`, `step`, `stage`, `merge`, `push`, `deploy`. |

MCP clients can read these settings but not change them. Over MCP: `xdev_observe_status` (it also reports whether approvals are on, the kinds, how often the computer asks, and what it offers now), `xdev_observe_push`, `xdev_observe_sync_library`.

### Approve on the web

With approvals on, a computer sends what waits for a person and what it would take a yes for: a plan to approve, the next step of a run, the draft of a stage, and, for the kinds its user added, a merge, a push, or a deploy request. Each offer carries a seal of what the yes depends on. The page shows a button for each offer the signed-in person may press: **Duyệt**, **Chạy bước**, **Merge**, **Push**, or **Deploy**, in **Điều hành** under **Chờ bạn duyệt** and in the run's details. The button opens what is approved, as text: the tasks of a plan (role, title, repository, model; the brief is read in VS Code or in the Lead session), what the setup check found, the draft of a stage, the branches of a merge, the target branch and title of a push, the deploys of a run.

| Who | May say yes to |
| --- | --- |
| The person whose machine it is | Every kind that machine allows. |
| Lead or Admin of the workspace | `plan`, `step`, and `stage` on any machine of the workspace. |
| Member | Only on its own machines. |
| Viewer | Nothing, and sees no offer. |

- `merge`, `push`, and `deploy` act with the git sign-in of the machine's owner, so only that person presses them, and the site asks for the password again when it was last typed more than 10 minutes ago. Wrong passwords count toward the sign-in lock. With company sign-in the site asks for a fresh sign-in at the provider instead, when the last one was more than 10 minutes ago (see **Re-checking before a merge, push or deploy**).
- A run that is not checked, or whose checks failed, shows the warning VS Code shows. Pressing **Vẫn merge** or **Vẫn push** goes ahead anyway, and the run is recorded as merged or pushed unchecked.
- The computer asks the site for decisions every 3 seconds while it has an offer out (every 5 when more than 50 machines send). Before it carries out a yes, it checks that it allows the kind, that it made the offer, that what was offered has not changed, that the yes is less than 10 minutes old, and that it has not carried it out before. Otherwise nothing is done and the site shows the decision as refused, with the reason.
- A yes from the web never opens a VS Code dialog that waits for an answer: where the button in VS Code would ask (for example which repository a run works in), the computer refuses and says why.
- Every yes shows a notice on the computer and is written to its audit log with source `web` and the person's name. On the site, **Audit** shows Admins and Leads every decision: who, what, when, from which address, and what the computer answered. A Member sees where the decisions on its own machines stand on the buttons and in the dialog, not in **Audit**.
- A decision that no computer picks up within 10 minutes expires; the person may then say yes again.
- A server from before this change ignores the offers; a computer from before it never sends any, so the page shows no button for it.
- **Duyệt tất cả (N)** appears in **Chờ bạn duyệt** when the computer offers one list (an offer of kind `all` with up to 20 items, each a `plan`, `step`, `stage`, or `merge` with a ref such as `plan:1a2b3c4d`). It opens the items, what the computer would do for each, and what the list leaves out and why; one confirm sends one `POST /api/decide` with the offer's id, its seal, and every listed ref. The right of **every** kind in the list is needed (so a Lead or an Admin may say yes to a list of plans, steps, and stages, and only the owner to a list with a merge), the password rule applies when a merge is in it, a ref that is not one of the offer's items is refused with 400, and the computer checks every item again through the same rules as the Squad board and `xdev_squad_approve_all`.

## On a phone

The site installs as an app: in Chrome on Android, **Cài ứng dụng** in the menu **Thông báo** (shown when the browser offers it) or **Install app** in Chrome's menu; on an iPhone (iOS 16.4 or newer), **Chia sẻ → Thêm vào MH chính** in Safari, which the menu says once. It opens full screen and keeps its own sign-in, apart from the browser. Without a network it shows one page that says so; nothing the site shows is kept on the phone.

In **Thông báo**, **Bật thông báo trên máy này** asks the phone for permission (only then, never when a page loads) and subscribes it; **Tắt thông báo trên máy này** ends it. Below that, each person picks what notifies them. A person has at most 10 phones; a phone that someone else turns notifications on for becomes theirs. Locking or removing a person ends their subscriptions.

| Kind | When | Who is notified |
| --- | --- | --- |
| Plan | A plan starts to wait | The owner of the machine, and the Leads and Admins of the workspace |
| Stage | A stage gets a draft | The same |
| Question | A step asks a question | The same |
| Step | A run waits for a person to start its next step | The same |
| Failed | A step of a run fails | The same |
| Merge, push, deploy | The machine offers it on the web | The owner of the machine only |

- Only people who may see the project, never a Viewer, and nobody of another workspace. A person is not notified of what their own yes on the web started.
- The first picture of a machine is what already waits: it notifies nothing.
- At most one push to a person every 30 seconds. A tap opens the app at the run or the workflow, where the buttons of **Approve on the web** are.
- A push carries nothing: no title, no project. The phone's app then asks this server what waits, with the person's sign-in, and gets at most 5 items, each once. When that fails (signed out, no network) it shows "Có việc chờ bạn trên xDev AI". So the push services (Google, Mozilla, Apple, Microsoft) learn only that a push was sent and when.
- The server sends only to those four services over HTTPS. A subscription to any other address is refused, so the server cannot be made to call an address inside the network. A send waits at most 10 seconds; a service that says the phone is gone (404 or 410) ends that subscription.

## The value page

**Giá trị** shows what each change took, as the machines measured it, and what it saved against a baseline the team entered. Every role sees it for the projects it may see, the money and the rate included: a figure whose inputs are hidden cannot be checked.

- A change is the runs of one request: a workflow with its runs, the tasks of one parallel plan, or a run alone, each with the runs that were merged into one of its own. A plan of three tasks meets the baseline once.
- For each change: **Yêu cầu → MR**, from the start of the workflow (without one, from the approval of the plan) to the last merge or push after the last commit; **Worker chạy**, the step time of its longest run; **Chờ người (tối đa)**, the lead time without the worker time, nights and weekends included, so the most it waited for a person; **Chi phí AI**; **Lần thử**; and **Kiểm tra**, the worst check of its runs. A change is in the period by when it was delivered.
- A change is counted when every run that needs it was merged or pushed after its last commit and its check passed. One that was merged or pushed while unchecked is listed with its figures and not counted. Each change that is not counted says why: still working, not delivered, delivered by a version that kept no time, failed, or unchecked.
- An Admin, or a Lead of the project, sets one baseline per project with **Đặt baseline**: the person-hours a change took before the tool, optionally its hours on the clock from the request to the merge request, the cost of a person-hour, its currency, and how much of it one US dollar is. The page shows who set it and when. Removing the project removes it.
- With one project chosen: **Nhanh hơn baseline** is the hours on the clock less the lead time; **Giờ tiết kiệm** is the person-hours less the wait, the least the change saved; **Tiền tiết kiệm** is the hours saved times the rate, less the AI cost times the dollar rate. A value below zero is shown as it is, and the totals are plain sums. Lead's own turns are on no run, so the AI cost is too low by them.
- A change with runs in two projects is a row in each, with the time and the cost of that part, and no saving: the baseline is for the whole change, and each part would save it again. The page says how many such changes the sums leave out, and the CSV has `spans` as their reason.
- **Tải CSV** downloads the same rows, for up to two years, with times in UTC. A cell that starts like a formula gets a leading `'`.

Over MCP, `xdev_workflow_metrics` returns the measured figures of the changes the window keeps, without a baseline or a saving.

## What is sent

VS Code and the standalone daemon send the same. [docs/operations-web-fields.md](../docs/operations-web-fields.md) lists every field, and a test compares it with what is sent.

Always, for a connected project:

- Run titles; each step's role, model, effort, state, tries, tokens, cost and time; the question of a blocked step and the summary of a failed one; branch names and merge request links.
- For a run that was deployed, per repository: its name, `from` and `to`, the deploy merge request, the `open` address of its deploy target, the status and time of the last health check, and what the machine learned of the deploy in GitLab: its `state` (`waiting`, `closed`, `deploying`, `pipelineFailed`, `deployed`, `up`, `down` or `unknown`), when it was merged (`mergedAt`) and when this run's version went live (`liveAt`), and its pipeline (a GitLab status and a link). Never the health address, which can name an internal path. Everyone who sees the run sees these, a Viewer too. The page shows the address under **Bản đã deploy** with the state, and a QR code that it draws itself only in the state `up` with a `liveAt`: this run's version is live and the health check answered 2xx. A deploy from an older extension has no state, and the page says it does not know which version runs. An `open` that is not an `http` or `https` address, carries a user name or a password, or is longer than 300 characters is dropped, and so is a state not in the list, a time that is not one, a pipeline status GitLab does not give, and a pipeline link that is not `http` or `https`; the rest is kept.
- The check state of a finished run that has a worktree and up to five reasons for it (that no verify command ran, or which step reported no tests). Failed verify commands are sent as a count, never as the text of a command. For a run that was merged or pushed anyway: which of the two, or both.
- For each run, when it was merged or pushed after its last commit, the id of its parallel plan and of the run it was merged into, and its whole cost with the reviews of an AI approver: two ids, one time and one number, for **Giá trị**. An older version of the extension sends none of them, and its changes show no lead time.
- The workflow's title, stages and current stage.
- Account names with their quota percentages. An email address in a name is shortened to its first letter and domain.
- The audit log's actions, with who did them and whether they worked. Not their details.

Only when the member turned it on:

- **Live log:** one line per tool call of a working step: the file it read or edited, the search, the command. No file contents. Common secret shapes in a command (tokens, `password=…`, credentials in a URL) are hidden before the line leaves the machine. That is a net for the usual shapes, not a guarantee.
- **Stage documents:** the approved result of each SDLC stage, the report, and the evidence file (`Evidence`), which names the person git has for each gate of a run. Common secret shapes are hidden here too.
- **Library:** skills, Squad memory notes and shared artifacts, as they are written.
- **Approvals:** what waits for a yes. For a plan, each task's role, a title made from the first sentence of its brief, repository and model, and what the setup check found; for a stage, its draft; for a merge, push or deploy, the branches, the number of changed files, the target branch and the title.

Never: API keys, sign-in data, source code, diffs, prompts, or chat text. The folders of the computer are replaced in everything but the library: a project's folder by its name, xDev AI's data folder by `<data>`, the home folder by `~`.

Each picture also has a random id of the workspace it comes from. It names nothing.

The project is named by a hash of its git remote's host and path, so every clone of one repository is one project, and by the repository name. No git identity is sent: the token says whose machine it is.

## The team library

With `xdevAi.observe.library`, a machine syncs about once a minute and when you run **xDev AI: Sync Library with Operations Web**:

- What changed on the machine goes up; what teammates changed comes down. A skill, note or artifact that someone deleted is deleted for everyone.
- When you and a teammate changed the same skill, yours stays and theirs is added as a disabled “(sync copy)” on your machine, also when both syncs come at the same moment. A machine with an older version of xDev AI does not say which version it knew: its text then replaces the other one, which is among the earlier versions.
- When you and a teammate changed the same note or artifact, the text of the machine that syncs later keeps its place, and the other one is kept as a copy that every machine gets: a second note, or an artifact named “(kept copy)”. The sync says so. A pin alone makes no copy. A machine with an older version of xDev AI does not say which text it knew: its text wins, and the other one is among the earlier versions only.
- **Earlier versions.** **Thư viện** keeps the newest 20 texts of each skill, note and artifact, at most 2,000,000 characters of each item, with who saved them; **Bản cũ** shows them. Those of a deleted item stay 90 days, in the list of deleted items, which holds the newest 1,000 of a project. Members, Leads and Admins who see the project read them, and it is in the record. To put one back, save its text again on a machine.
- **A secret that was saved by mistake** stays in the earlier versions after you change or delete the item. An Admin or a Lead removes them with **Xoá các bản cũ**, and the record says who did. What is in the library now stays: look for a “(kept copy)” with the same secret, delete it on a machine, and remove its earlier versions too. Backups made before still hold it.
- An item that a teammate changes while your deletion of it is on its way stays, and comes back to your machine.
- A server whose library is empty or was restored from an older copy is filled again from the machines. Nothing is deleted on them. The other way round, a computer whose state file was lost takes the library from here, and deletes nothing. Both need this version on the machines.
- With `xdevAi.memory.folder`, a note is deleted for the team when you delete it in Squad. A file that git takes away or puts back as it was, with a branch switch or `git stash`, deletes and changes nothing here. This server knows such a text by the earlier versions it keeps, so a new clone sends no old ones either. The summary of a sync says how many notes have an earlier text on that computer, and a sync by hand offers to take the team's.
- A project whose repository moved to another address is another project here: the library is sent there anew, and the old one stays until an Admin removes that project.

### What the workspace shares

Each project has its own shelf. The workspace has one more, for what every project needs: conventions, a review checklist, an analysis or a design that several repositories build on. In **Thư viện**, an Admin or a Lead:

- adds a document with **Thêm tài liệu dùng chung** (typed, or read from a Markdown, text, HTML, or JSON file of up to 200,000 characters); saving it again makes its next version;
- shares a skill, a note, or a document of a project with **Dùng chung**, and takes one back with **Bỏ**.

A machine of any project of the workspace receives these with its next sync, marked **Cả workspace** on the page. When a project has an item of the same name, the project's own is used there. A shared item that a member deletes or edits on a machine comes back or stays the project's own copy: the shelf of the workspace changes only on the site.

Where a document belongs:

| Document | Keep it |
| --- | --- |
| Documentation that changes with the code | In the repository, reviewed with the code. |
| Analysis, design, spec, or report of one project | As an artifact in VS Code; it syncs to the project's shelf. |
| The approved result of each SDLC stage | Sent with `xdevAi.observe.documents`; read in **Lưu trữ**. |
| Conventions and references for several projects | On the shelf of the workspace. |
| A short rule every agent must follow | As a Squad memory note, shared with **Dùng chung** when it holds for every project. |

Skills and notes that come down are given to that member's agents as instructions. A machine with a token can read and change the library of every project of its workspace whose id it knows, and reads what the workspace shares, so give tokens only to people who may instruct the team's agents, and revoke the token of a machine you no longer trust. Do not put passwords or keys in the library.

### The knowledge repository

A workspace can have one knowledge repository: the git repository where the team keeps its shared documents. A machine whose user chose it (**xDev AI: Choose Knowledge Repository**) and that shares the library sends a list of its documents with each library sync: for each document its path, its first heading, its size, the id of its content in git, and the commit and date of its last change; and for the repository its `origin` address without sign-in data, the branch, the commit, and the ids of its newest 200 commits. No document content is sent, and the server never reads the repository itself.

- The server keeps one list per workspace: the one of the newest commit. A list from a clone that is behind does not replace it; the page shows that machine as behind. Of two clones on different lines of commits, the one whose head commit was made later is kept.
- **Thư viện** shows the list by top folder, with a link to each file at that commit when the host is `github.com` or is named `gitlab.…`. **Mở kho** names the host it opens. Members, Leads and Admins see the list; a Viewer does not.
- An Admin or a Lead removes the list with **Bỏ danh mục**. The repository is not touched, and a machine that still has it chosen sends the list again.
- A machine that is removed in **Quản trị** is no longer named with the list.
- A path that points outside the repository, and a remote address that is not `https` or carries a user name or a password, are dropped. So is a date that is no date or lies more than a day ahead.

## What the server keeps

Everything is in the data folder. **Back up and restore** above says how to keep a copy.

| Data | Kept |
| --- | --- |
| Runs, steps, workflows, cost per day | 24 months |
| Runs that work and workflows that are open | They end after 30 days without a picture of them; the next one brings them back |
| Audit entries | 36 months |
| Decisions on the site | 36 months, with the person, the address, and the computer's answer |
| Offers | Until the computer sends its next picture |
| Notification events (`push.json`) | 7 days |
| The key that signs pushes (`vapid.json`) | Until the folder is cleared; a new key means every phone turns notifications on again |
| Phones that take notifications | With the person, in `users.json` |
| Step logs | 3 months, 4,000 lines per run |
| Stage documents | Until the folder is cleared |
| Library | Until a member deletes the item on a machine, or an Admin or a Lead takes a shared item back |
| Earlier versions of the library (`library/<project>/history/`) | The newest 20 of an item, at most 2,000,000 characters; 90 days after the item was deleted, for the newest 1,000 deleted items of a project |
| Users, machines, and workspaces (`users.json`) | Passwords as scrypt hashes, tokens as SHA-256 hashes. With company sign-in: each account's email and provider identity (`iss`, `sub`), the identity lock list, and the names of deleted accounts. No provider token is kept |
| The record of reads and the security log (`access/`, one `YYYY-MM.jsonl` file per month) | 12 months (365 days); the daily prune deletes older months. Removing a project or a machine leaves its entries |

Removing a user from a workspace ends the tokens of the machines that person connected to it; what they sent stays. An account that is in no workspace any more is removed. **Xoá** on a project in **Quản trị** removes its runs, logs, workflows, stage documents, daily figures, baseline, and library; a machine that still sends the project brings it back with the runs that machine still has.

## Security

- Passwords are hashed with scrypt. Sessions are random ids in an `HttpOnly`, `SameSite=Strict` cookie, held in memory: restarting the server signs everyone out. A password session ends after 12 idle hours or 7 days; a session opened at the company's provider ends after 12 idle hours or 24 hours, whichever comes first, and a merge, push or deploy in it is re-checked at the provider.
- Five wrong passwords for one user, or thirty from one address, within 15 minutes lock sign-in for that user or address until the 15 minutes pass.
- A request that changes something must carry the page's own header and come from the same origin.
- The pages load scripts and styles from the server only (`Content-Security-Policy`), and show everything a machine sent as text.
- Every field a machine sends is checked and cut to size before it is stored; request bodies are limited to 2 MB for data and 8 MB for the library.

- With company sign-in, someone who takes over the provider, or a person's account there, signs in as that person: the provider is trusted for `email_verified` at the first link. An owner's password works only while the provider fails or after a start with `--break-glass`, and every owner is told. The login transaction cookie is `SameSite=Lax` for 10 minutes and holds no identity; the session cookie stays `Strict`. `id.xdev.asia`, `ops.dev.xdev.asia` and every other application under one domain are one site for browsers: use an `https` public URL, so the `__Host-` cookie names apply.
- Who read what is recorded (see **The record**). It is a file of the server, not signed, and it records who received content, not who read it on screen.

The server has no built-in HTTPS redirect or rate limit for signed-in users. Put it behind your usual reverse proxy when it is reachable from outside the team's network.

### What someone who took over the server could do

For a computer with approvals on, and only for the kinds it allows: say yes to whatever that computer offers at that moment, under any user's name. Not possible: making a plan, changing what a plan or a commit holds, running a command, changing a setting, or reading code. Together with the library, which already comes down from the server, they could add a note for the agents and then approve a plan that waits. That is why `merge`, `push`, and `deploy` are off until a person adds them at the computer, and why every yes shows a notice there and is written to its audit log. Someone who takes over the account of a person who may approve can do the same within that person's rights.

### Switching on company sign-in

- Switching on needs a restart, which signs everyone out; with an `https` public URL the cookie names change to `__Host-`, which signs everyone out too.
- Owners sign in with the password, then link their identity with **Liên kết tài khoản công ty**; after that their password is break-glass only.
- Every other account whose email is set, verified and ASCII at the provider is linked at its first sign-in. Fill the emails in **Quản trị** first; this works with sign-in off. Anyone else waits, and an owner links them with **Là tài khoản…** or an Admin adds them as new. An account that is not linked cannot sign in; **Quản trị** shows who is not.
- The first start of this version fills the list of deleted names from the stored data. `access/` starts empty: there is no record of what happened before. With sign-in off the record and **Truy cập** work too, and the stage draft is read from `/api/offer` when its approval opens.
- Machines keep their tokens and phones their subscriptions. `users.json` gains optional fields; an older server ignores them.
- Switching off again: accounts that are not owners have no password. An owner sets one in **Quản trị**, or runs `reset-password`.

## Tests

`npm test` at the repository root runs them with the extension's tests: `test/ops-server.test.cjs` (HTTP, roles, storage), `test/ops-web.test.cjs` (the pages in jsdom), `test/ops-library.test.cjs` (earlier versions and kept copies), `test/ops-backup.test.cjs` (backup and restore with the real program), `test/team-store.test.cjs` (two daemons and this server as programs of their own), `test/qr.test.cjs` (the QR encoder of the page), `test/ops-oidc.test.cjs`, `test/ops-access.test.cjs` and `test/ops-oidc-sign-in.test.cjs` (company sign-in against a fake provider, and the record), `test/ops-push.test.cjs` (push notifications against a stand-in push service, and the service worker), and `test/observe-command.test.cjs` (the extension against a real server).

The PNG icons are made from `public/icon.svg` by `node server/tools/icons.cjs`; run it again after a change to the SVG.
