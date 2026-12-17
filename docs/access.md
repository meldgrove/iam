# Managing access

A profile gives someone the usual accounts for their work. A team adds
permissions for shared work. An **access group** bundles the accounts and
sign-in permissions for a particular purpose. A person can get the same
group through their profile, several teams and a direct assignment. They
keep the permission while any path still grants it.

## Connect a tool and grant access

1. A superadmin sets up a [connection](connections.md). Import its groups
   where available. For a tool without a writable API choose a manual
   connection. The worker will create tasks for the people who operate it.
2. Open **Applications** to see registered sign-in clients, account
   connections and which groups, profiles and teams use them. Register a
   bundled client through the [ZITADEL installer](bundled.md).
3. In **Access groups**, choose **Add access group**. Name it for a purpose,
   for example *Design collaborators*. Select accounts and permissions.
   An account can be granted without any additional provider groups.
   Select sign-in separately for a registered app. One group can do both.
4. Select profiles, teams or individual people. A direct membership may
   have a last day. Admins manage account groups. Only superadmins can
   edit groups that include bundled sign-in.
5. Save and review the people affected. Check the before and after lists
   and the account work that will be queued. Cancel to leave things alone.
   **Confirm and apply** commits the policy and jobs together. A changed
   preview requires another confirmation. The worker performs the remote
   changes afterwards. Follow failures, holds and manual work in **Jobs**
   and **Tasks**. During onboarding, scoped changes keep unrelated tasks
   and the person stays in onboarding until all the work finishes.

For example, attach the design group to the Product team and add one
contractor directly through Friday. If the contractor joins Product on
Thursday, losing the direct path after Friday leaves the team grant intact.

Edits to shared profiles and teams use the same review. For a single
person, open their page to compare the sources of desired access with
the accounts and groups last observed. After editing their profile or
teams, use **Apply access** to update connected accounts. A comparison
reads actual accounts without changing them. Imported provider groups
are separate from IAM access groups.

## Switch sign-in one app at a time

ZITADEL verifies passkeys. For each member, link the IAM user to the
correct person **before enrollment**. The verified subject stays fixed.
An email match never grants sign-in. Keep independent administrator
accounts separate. See [enrollment and recovery](bundled.md#first-enrollment).

Build the access groups first. In **Applications**, a superadmin chooses
**Review migration** for a registered app. Review every existing linked
approval, including people who would lose access. Confirming replaces
those approvals with rules for active linked people. There is no second
per-person approval for ordinary sign-in. Independent operators keep
their existing approvals. The switch is per app and has no undo button.
Check your backup and the access preview before confirming.

- Hub supports sign-in. CRM supports viewer and staff, Helpdesk supports
  requester, and Event supports organizer. Configure the corresponding
  ordinary groups in each app. Keep administrator roles separately reviewed
  in that app. Backup and IAM staff access still need individual approval.
- A recovered identity needs a superadmin to restore app access explicitly
  before the rules apply again. Withdrawal takes priority over every rule.
- External OpenID Connect installations can manage connected accounts and
  provider groups. Their provider and apps control sign-in. Existing legacy
  IAM passkey installations keep their client rules.

## Request and review access

An admin can mark a group **requestable**. With bundled ZITADEL, choose
**My access** on the sign-in page. An active linked member can see their
permissions and request a published group without IAM staff access.
Linked staff using a direct external provider can also open **My access**.
Choose a group, read its included permissions, enter a reason and optionally
a last day. Open requests can be cancelled.

An IAM approver or admin reviews the request in **Access requests**.
Both sides see team permissions that come with the requested accounts.
If permissions change before approval, reload and review them again.
The requester cannot approve their own request. Approval adds direct
membership and queues account work. Changing a group's definition closes
requests for its previous permissions. Through dates include the entire
day in IAM's configured time zone. Expired memberships stop granting
sign-in immediately and the schedule queues account changes.

## End access

Start **Offboarding** from the person's page or use scheduled offboarding.
IAM deactivates the linked user, ends IAM sessions, queues bundled
withdrawal and closes pending requests. It removes direct memberships.
Profile and team history stays on the person. The worker disables known
and entitled accounts, including tasks for disabled connections.
Check outstanding jobs and tasks until the work is complete. For an
unlinked user sharing the work email, IAM asks someone to verify ownership.
Connected apps enforce their own session lifetimes and recheck intervals.
