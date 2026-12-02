# HMB HRIS — Operations Guide

Everything here is for the person running the server (`/var/www/html`, pm2 process `hmbHRIS`).
Requires **Node 16 or newer** (the backup code uses `stream/promises`).

## 1. What was added

| Feature | Where you see it |
|---|---|
| **Audit log** — who changed what, when, from where. Leave balances, payroll, salary and profile edits keep before/after values. Tamper-evident. | Admin → Settings → **Audit Log** |
| **Backups** — safe nightly snapshots, checked after they are made, with retention. | Admin → Settings → **Backups & Health** |
| **Safe deploy** — backup first, restart only if needed, health check, automatic rollback. | `./scripts/deploy.sh` |
| **Restore** — put a backup back; the database it replaces is kept. | `./scripts/restore.sh` |
| **Uptime alert** — a Teams message when the system is down / back. | `scripts/healthcheck.sh` (cron) |
| **"New version" notice** — open tabs are told to refresh after a deploy; an old page asks before saving. | All three portals |
| **Public-file protection** — `server.js`, `.env`, `*.db`, backups, etc. are never served from `public/`. | automatic |

## 1b. Leave balances — days come off only when a leave is APPROVED

**The rule (one rule, used by every screen):**
* **Filing** a leave (employee portal, or HR/admin as Pending) → the balance does **not** change.
* **Approving** it (Supervisor portal, admin Leave Tracker, management) → the days are deducted **once**.
* **Denying, un-approving (back to Pending), shortening or deleting an approved leave** → the days are given back.
* Cancelling a Pending leave → nothing to give back (nothing was taken). Without-pay leaves and leave types other than VL/SL never touch a balance.
* A balance never goes below 0. If an approval needs more days than are left, the Audit Log says **"BALANCE WAS SHORT by n day(s)"** instead of hiding it.

**For supervisors (Leave Requests screen):** each pending paid VL/SL request now shows the staff member's balance and what it will be after approval (green), or a red warning when the leave needs more days than are left. The confirm prompt states exactly what will be deducted ("This takes 2 days off RENZ's VL balance (2.95 → 0.95)"). Unpaid leaves and leave types other than VL/SL say that no balance is used. Supervisors can approve only their own staff's leaves (anything else is refused), and approving the same leave twice — e.g. a double click — deducts once.

**Known limitation — approving beyond the balance.** If a paid leave needs more days than are left, approving it takes only what is left (the balance stops at 0, and the Audit Log says "BALANCE WAS SHORT by n day(s)"). If that leave is later denied or deleted, the **full** days are given back, so the balance can end higher than it started (e.g. 1 day left, approve 3 → 0, deny → 3). Until this is changed, avoid reversing leaves that were approved short; HR can correct the balance in Edit Employee.

**One-time change on the first start of this `server.js`.** Under the old rule, leaves that are *still Pending* were already charged when filed. The new server gives those days back **once** (otherwise approving them would deduct a second time). Before it does, it saves a copy of the database as `backups/pre-leave-policy-change-<date>.db` (keep it for a few weeks; it is not shown on the Backups screen). Every change appears in the Audit Log (by `system`: "policy change: pending leave #12 no longer holds days — returned 2 days") and in the table `schema_migrations`. It cannot run twice. Check after the first start: `pm2 logs hmbHRIS --lines 20 --nostream | grep "Leave policy change"`.
Employees will see their balance go **up** by their pending days at that moment — tell them why. If a Pending leave was filed when the balance was already too low, its refund can be slightly more than what was actually taken: review with the safety copy if a balance looks too high.

**`server.js` is self-contained** (the audit and backup modules are inlined), so deploying is **replacing that one file**. Check what is live:

```bash
grep -c leaveHoldsBalance /var/www/html/server.js     # 0 = the OLD code is running (deducts at filing and again at approval)
grep -c "require('./lib" /var/www/html/server.js      # must be 0 for the self-contained file
```

**People already affected by the old "deducted twice on approval" bug** cannot be found automatically (the database never recorded who approved a leave, or when). Use the read-only report to narrow it down:

```bash
cd /var/www/html
node scripts/leave-reconcile.js --since 2026-10-01 --detail     # use a date when the old code was live; omit --since for all time
```

It lists, per employee, the Approved + With-Pay VL/SL leaves in that period and the **most** they could be owed (the true amount is usually less: only leaves approved from the Supervisor portal were double-charged). Check those with the supervisors, then correct each balance in **Edit Employee** — the Audit Log records who changed it and from what to what. It also saves a CSV in the (private) backups folder.

**Tests:** `tests/leave_matrix_test.js` runs 800 random operations and checks after every step that each balance = starting balance − days of currently Approved leaves; `tests/leave_policy_migration_test.js` checks the one-time change.

## 1c. Checking a time log that looks wrong

```bash
cd /var/www/html
node scripts/timelog-diagnose.js --employee "gerald villanueva" --from 2026-11-01 --to 2026-11-15     # or: --id 12
```
Read-only. For every day it prints what the Time Logs screen shows (same shift lookup, same late/undertime maths, same Absent/Leave/Holiday/Rest-day rules) and, under any day that may look inaccurate, **the reason**:

| Reason | What it means |
|---|---|
| `MULTIPLE_ROWS` | Two or more rows exist for the day. The screen shows only the newest and **hides the others**, so its times may not match what he really did. The hidden rows are listed. |
| `NO_TIME_OUT` / `NO_TIME_IN` | He never clocked out (or the row has no time-in), so undertime/lateness can't be worked out. |
| `OUT_BEFORE_IN`, `PUNCH_ORDER` | Times are in the wrong order — usually a wrong AM/PM in a manual edit. |
| `LUNCH_OPEN`, `MERIENDA_OPEN`, `MERIENDA_OVER` | A break was started but not ended, or merienda ran past 30 minutes. |
| `DEFAULT_SHIFT` | **No shift is assigned**, so everything is measured against 08:00–17:00. Assign the shift in Shift Management. |
| `OVERRIDE_DAY` | A weekday override applies (e.g. every Monday is a different shift). |
| `OFF_SHIFT` | A punch more than 2 hours before the shift starts. |
| `ABSENT` | No punch and no **Approved** leave on a working day (a Pending leave does not count). |
| `LEAVE_AND_PUNCH` | An Approved leave covers the day but he also punched; the screen shows the punch, not the leave. For a **half-day** leave the screen shows a "Half Day" badge **and** the late/undertime for the half she worked. |
| `REST_DAY_PUNCH`, `HOLIDAY_PUNCH` | Worked on a Saturday/Sunday or a holiday. |
| `OFFSET_APPLIED` | An offset (filed on the Offsets screen) exists for that day. **The screen takes an offset off Late first, then off Undertime**, and shows only what is left plus a purple "⏱ −N offset" badge — so a day can show no Late at all, only Undertime and the badge. The report prints the raw late/undertime, the offset, and the result. |
| `OFFSET_UNUSED` | An offset is filed for a day with no punch, so it does nothing. |
| `EDITED_AFTER_INSTALL` | Someone edited that row (name and time shown). The audit log records who and when, not the old and new times. |

**Half-day leave is recognised however the list is viewed.** With both From and To dates set, the Time Logs screen also shows On Leave / Holiday / Absent / Rest-day rows; without dates it is a plain list of punches. Half-day leave now applies in both views (before, the plain list ignored it and showed a full day's undertime, e.g. `Late +20m  UT -4h 30m`).

**Offsets and what the screen shows.** An offset is taken off Late first, then Undertime, so the figures can be smaller than what really happened. The Late/Undertime cell now also says what the offset covered — e.g. `UT -15m` · `Covered by offset: late 24m · UT 36m` · `⏱ -1h offset` — so a covered Late stays visible. The figures used for totals and the CSV are unchanged. (`tests/gelwina_real_data_test.py` uses a real employee's records.)

**Half-day leave and lateness.** On a day with an Approved half-day leave, only one half of the shift is expected. The leave record does not say which half, so the screen (and this report) reads it from the punches: punched in at/after the break (12:00) → afternoon worked, **late counts from the end of the break (1:00 PM)**; clocked out by the end of the break → morning worked, **undertime counts from the start of the break (12:00)**; anything else (she worked the whole shift) is measured as a normal day. The same rule feeds the Time Logs screen, the CSV export and the offset balance panel (before, the CSV and the panel used full-day figures for these days). `tests/halfday_rule_test.js` and `tests/halfday_ui_test.py` cover it.

Manual edits made **before** the audit log was installed leave no trace in the record itself. `tests/timelog_rules_match_test.js` proves the report's late/undertime equal the screen's on 20,000 random cases.

## 1e. Switching an account between Supervisor and Employee

Admin → **User Accounts**. A supervisor row has **⬇ Make employee**; an employee row has **⬆ Make supervisor** (full admins only; nobody can change their own role; management, HR-intern and admin accounts are not switchable here — admins keep their separate "Make read-only / Allow editing" button).
* **Takes effect immediately**, even if the person is signed in: the server re-checks every signed-in person's role against the database on each request (before, only admins were re-checked, so a demoted supervisor could keep approving leave until their session expired, and a deleted employee/supervisor account kept working). On their next page refresh they land in the right portal (Supervisor ⇄ Employee).
* **Demoting a supervisor:** the confirm box shows how many staff are assigned to them, how many of those would have **no other supervisor**, and how many of their **leave requests are pending** (an admin must then approve those, in the Leave Tracker). Their **team list is kept**, so making them a supervisor again brings the team back without re-assigning.
* **Promoting an employee:** after you confirm, the "Subordinates" panel opens so you can assign their team (a supervisor with no team can approve nothing).
* Every switch is in the Audit Log ("User role changed", with the staff/pending-leave numbers); refused attempts are logged as REFUSED. `tests/team_role_api_test.js` and `tests/team_role_ui_test.py` cover it. **Restarting the server signs everyone out** (sessions are kept in memory), so deploy outside busy hours.

## 1d. Org Chart

Admin → **Org Chart** shows the reporting lines as a **chart** (boxes joined by lines, top person dark) or as the original indented **list** (buttons at the top). It is built from each active employee's **Immediate Superior** field on the 201 file, matched to another active employee's name (not case-sensitive; extra spaces are ignored).
* **Chart tools:** click "N reports ▾" on a box to hide/show that team; **Expand all / Collapse all**; **− / + / Fit** zoom (Fit shrinks a wide chart to the screen width); **Print** prints only the chart. A very wide chart scrolls inside its own box instead of stretching the page.
* **Problems are shown, not hidden:** people who have no team and no matching superior are listed under **"Not placed under anyone"** with the reason (no superior set / superior name not found or no longer active / lists themselves). Two people who report to each other (a loop) are drawn with a "Reporting loop" warning (the old screen dropped them entirely).
* Names are escaped (HTML typed into a name is shown as text). `tests/orgchart_ui_test.py` covers it.

## 2. Files and where they go (repo layout)

```
server.js                 (repo root — replaces the old one; self-contained, lib/ is NOT required to run it)
lib/audit.js              NEW
lib/backup.js             NEW
scripts/backup.js         NEW   (+ deploy.sh, healthcheck.sh, restore.sh, leave-reconcile.js — make the .sh files executable)
public/admin.html  public/employee.html  public/supervisor.html
public/version-check.js   NEW   (must be inside public/)
OPERATIONS.md             (this file, repo root)
```

Add to `.gitignore` (never commit data):

```
db/
backups/
uploads/
node_modules/
.last-deploy
.env
ecosystem.config.js
```

Make the scripts executable once, and keep that in git:

```bash
chmod +x scripts/*.sh
git update-index --chmod=+x scripts/deploy.sh scripts/healthcheck.sh scripts/restore.sh
```

## 3. One-time setup on the server

**a) Environment variables** (put them in `ecosystem.config.js`, which is git-ignored, so `pm2 restart --update-env` keeps them):

```js
module.exports = { apps: [{
  name: 'hmbHRIS', script: 'server.js', cwd: '/var/www/html',
  env: {
    PORT: 3000,
    SESSION_SECRET: 'PASTE-A-LONG-RANDOM-STRING',        // openssl rand -hex 32
    ALERT_WEBHOOK_URL: 'https://…webhook.office.com/…',  // optional: Teams incoming webhook
    // BACKUP_DIR: '/var/www/html/backups',   BACKUP_HOUR: 2
  }
}]};
```

Then `pm2 start ecosystem.config.js` (first time) or `pm2 restart hmbHRIS --update-env`.
Everyone is signed out once when `SESSION_SECRET` is first set (sessions are kept in memory and are also lost on every restart).

**b) Teams alert** (optional but recommended): in the Teams channel → ⋯ → *Connectors / Workflows* → *Incoming Webhook* → copy the URL into `ALERT_WEBHOOK_URL`. It is used both for failed backups and for the uptime check.

**c) Uptime check** — add to cron (`crontab -e`):

```
* * * * * ALERT_WEBHOOK_URL='https://…' PORT=3000 /var/www/html/scripts/healthcheck.sh >> /var/log/hmb-health.log 2>&1
```

It alerts after **2 failed checks in a row**, once, and again when the system recovers. (A free external monitor such as UptimeRobot pointed at `https://your-host/healthz` also works and catches the case where the whole server is off.)

**d) Copy backups off the server** (a backup on the same disk does not survive a dead disk). Example nightly cron at 03:30:

```
30 3 * * * rsync -a --delete /var/www/html/backups/ backupuser@other-host:/srv/hmb-backups/
```

or `rclone sync /var/www/html/backups remote:hmb-backups`.

**e) First deployment of this release** — `deploy.sh` is not on the server yet, so do it by hand once:

```bash
cd /var/www/html && git pull
pm2 restart hmbHRIS --update-env     # or: pm2 start ecosystem.config.js
curl -s localhost:3000/healthz       # → {"ok":true,"version":"…"}
```

Then hard-refresh (Ctrl+Shift+R). From now on use `./scripts/deploy.sh`.

## 4. Everyday deploy

```bash
cd /var/www/html
./scripts/deploy.sh              # normal
./scripts/deploy.sh --dry-run    # show what would happen, change nothing
./scripts/deploy.sh --stash      # you hand-edited tracked files on the server; keep those edits
./scripts/deploy.sh --rollback   # go back to the version before the last deploy
```

What it does: fetch → refuse if there is nothing new, the branch diverged, or tracked files have uncommitted edits → **backup (`pre-deploy`)** → pull → `npm install` only if `package.json` changed → restart **only if** `server.js`, `lib/` or `package.json` changed (page-only changes need no restart and nobody is logged out) → wait for `/healthz` → **roll back automatically** if the new version does not come up.
If `--stash` finds your edits conflict with the new code it stops **before restarting** and tells you the two commands to finish.
Other options: `--yes`, `--skip-backup`, `--no-rollback`, `--force-restart`.

Rollback never touches the database. (Database changes in this system are additive, so the previous code runs fine against the current database.)

## 5. Backups

* **Automatic:** every night after 02:00 (server time), and once if a night was missed. Not at the same time as a deploy backup: a backup taken in the last 20 hours is not repeated.
* **Manual:** Admin → Backups & Health → *Back up now*, or `node scripts/backup.js`.
* **Where:** `/var/www/html/backups/` (outside `public/`, never downloadable by URL). Each backup is `hris-YYYYMMDD-HHMMSS-reason.db.gz` plus a small `.json` manifest (row counts, version, audit-log anchor).
* **Retention:** newest 14, plus the newest of each of the last 8 weeks and 6 months. Older ones are removed automatically.
* **Checked:** every backup is opened and `integrity_check`ed *as a copy* before it is kept.
* **Never copy `db/hris.db` by hand while the server runs** — the database is in WAL mode and a plain copy can miss recent changes. Use the backup tools.
* Download a backup: Backups & Health → *Download* (full admins only; it is the whole database, including pay data).

## 6. Restore

```bash
cd /var/www/html
ls backups/                                   # or see the list on the Backups & Health screen
./scripts/restore.sh backups/hris-20261113-020005-scheduled.db.gz
```

It checks the backup first, shows employee/audit counts for both, asks to confirm, stops the app, **moves the current database aside** (`db/hris.db.before-restore-<time>`, complete with its WAL), puts the backup in place, starts the app and waits for health. To undo a restore: stop the app, move the `before-restore` file back to `db/hris.db`, start the app.
**Try a restore on a spare copy once** so you know it works before you ever need it.

## 7. The audit log

**Recorded automatically:** every successful, failed or refused change request — who (account + role), when, from which address, what. Includes sign-ins and failed sign-ins, user/role/password changes, leave filed/approved/denied/edited/deleted, credits, employee profile edits, payroll saves, payslips, settings, shifts, backups and exports, and server starts (with the version, so deploys show up).
**With before/after values:** every leave-balance movement (`VL 2.95 → 0.95`, and why), credits, profile fields (pay, balances; identifiers like bank/TIN are marked "changed" without the value), and payroll — only the figures that actually changed, per employee.
**Never recorded:** passwords, API keys, tokens, signatures, request bodies in general. Routine clock punches and plain page reads are not logged.

**Screen:** filters (dates, who, area, outcome, employee, search), expandable details, CSV export. A request and the detail entries it caused are shown together (↳).
**Integrity:** the log cannot be edited or deleted through the application, and each entry is chained to the previous one. *Verify integrity* re-checks the whole chain and compares it with the audit head stored in each backup (which also catches deleted newest entries). If it ever says the log "does not check out", someone changed the database directly — don't touch anything, note the entry number shown, and investigate (database file access, `pm2` logs, who has SSH).
**Retention:** kept indefinitely (a few MB per year).

## 8. Security checklist (do these once)

1. **Change the default admin password** (`admin123`) — User Accounts → reset the `admin` password. The Backups & Health screen shows a red warning until you do.
2. **Set `SESSION_SECRET`** (see 3a).
3. **Check `public/`**: nothing but pages, scripts, images and manifests. `ls /var/www/html/public` — remove any stray `server.js`, `*.db`, `*.zip`, `.env`. (The server now refuses to serve those, but they should not be there.)
4. If the GitHub repository is not private, rotate any secret that was ever committed.
5. Put the site behind HTTPS (nginx) if it is reachable from outside the office.

## 9. Troubleshooting

| Symptom | Check |
|---|---|
| **502 Bad Gateway** | `pm2 status` · `pm2 logs hmbHRIS --lines 50 --nostream --err` · `curl -s localhost:3000/healthz` |
| Yellow bar "HMB HRIS was just updated" | A deploy happened while the page was open. Finish, then Ctrl+Shift+R. |
| A user is asked "This page is out of date… Save anyway?" | Same cause — they should refresh first. |
| "Back up now" fails | Check disk space (shown on the screen), and that `BACKUP_DIR` is writable by the pm2 user. |
| Backups stopped | Backups & Health shows an amber warning after 36 h; check `pm2 logs` for `[backup]`. |
| Deploy rolled back by itself | The new version crashed on start; `pm2 logs hmbHRIS --lines 50 --nostream --err` shows why. Your data was not touched. |

## 10. Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | 3000 | HTTP port |
| `SESSION_SECRET` | built-in default (**warns**) | Signs session cookies |
| `BACKUP_DIR` | `<app>/backups` | Where backups are kept |
| `BACKUP_HOUR` | 2 | Hour (server time) after which the nightly backup runs |
| `ALERT_WEBHOOK_URL` | — | Teams/Slack incoming webhook for failed backups & uptime alerts |
| `APP_VERSION` | git short hash | Version shown in `/healthz`, the log and the screen |
| `HRIS_DISABLE_BACKUPS` | — | `1` switches the nightly backup off (tests only) |

## 1f. 13th Month Pay — emailing payslips
- **✉ Send payslips** (top bar of the 13th Month Pay page) lists the employees shown by the current *Show* filter, with the email saved in HRIS, their 13th month amount and whether a payslip was already sent. Tick who to send to and press **Send**. The per-employee view also has **✉ Email payslip** for one person.
- Each person gets only their own email: basic pay per payroll date, total basic pay, ÷ 12 = 13th month. It reuses the existing EmailJS payslip template (Total Earnings and Net Pay show the 13th month amount; the breakdown is in the Notes line).
- People with no valid email in HRIS, or no amounts, cannot be selected. A failed send is shown in the Status column and is not marked as sent, so it can be retried. "Select all not yet sent" avoids duplicates.
- Sent date/address is stored on the tracker row (`sent_at`, `sent_to`) and every send is in the Audit Log ("13th month payslip emailed"). Read-only admins cannot send.
- Deploy: replace `server.js` (adds the two columns automatically) and `public/admin.html`, then restart.
- Tests: `tests/thirteenth_send_api_test.js`, `tests/thirteenth_send_ui_test.py`.
