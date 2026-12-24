# Showroom Tiles 3.1

## Customer carts

Choose Start sale on Home. All new orders and extra designs go through the cart. For an existing draft choose Orders > Draft > Move to cart. Each new tile and rate saves immediately in the customer cart. Returning customers open their latest active cart. Choose Other carts / new cart for another project. Use View cart to adjust quantities and rates. Save changes keeps an open quote. Confirm order saves revisions and reserves stock together. Restart the server after replacing both server.js and index.html.

## Saved rates

Quantities are optional until checkout. Close cart keeps the saved rates without placing an order. The customer profile shows the maximum and last quoted rate for each design. Check the phone number before sending any quotation.

Reception, sales and admin can convert a quote, create and edit orders, confirm reservations and cancel remaining quantities. Confirmation uses normal stock reservation and active-order merging. If stock is short, the operator can accept a backorder or cancel. A failed conversion leaves the quote open. Revisions and conversions require the current record version. Rate-only entries need a quantity before conversion.

## Daily shortcuts

Use Find or press / outside a form field. Enter a customer name, phone number, tile name, or # followed by a record number. Search results depend on the signed-in role. Open a result to jump to the record. Use Search list beside long selectors.

Home shows the work relevant to each role. Low stock means 10 or fewer available tiles, including zero. This is a display filter only. To purchase uses actual shortages. Billing trends use current invoice values grouped by creation date in India. Staff activity counts audit events including sign-ins. Customer timelines show dated records available to the signed-in role.

For one shared tile showroom and godown. Use one server and database. Each employee signs in separately. The interface works through a browser and requires a connection.

## Existing users

Create a verified backup before replacing application files. Preserve data.db, its journals and backups. Use a copy of your data for a trial. Keep your existing installation untouched until you have checked the upgrade.

## New Windows installation

1. Install Node.js 24. Extract the ZIP into a writable folder on the host PC.
2. Double-click Start.cmd and choose an administrator password of at least 6 characters. Keep the terminal open.
3. Open http://127.0.0.1:3000 on that PC. Sign in as admin. Under Team, create separate logins for sales, reception, godown and accounts. Choose long unique passwords.
4. Under Stock, add designs. Use design name, colour, finish, Endless or Not endless, brand and size and one consistent whole-tile unit. Enter initial saleable stock through Adjustment with a reason. Record incoming purchases with damaged quantity included in total received.
5. Stop with Ctrl+C. Start again from the same folder. See DEPLOY.md for employee access from other devices. Do not copy the application database onto multiple devices.

## Daily use

Read STAFF-GUIDE.txt. The Stock screen updates during a search. Refresh other screens before acting on older data. Physical = saleable + damaged + quarantined. Available = saleable minus reserved. Booked = reserved + backorder. Pending means undelivered. Printing a slip does not deduct physical stock. Release deducts it once.

New bank transfers, UPI payments and cheques require a reference. References must be unique within each method among unreversed receipts. For one transfer covering several invoices, select the customer and record the actual amount once with the original reference. Do not split the transfer or add suffixes. The receipt clears the oldest invoices first and keeps any excess as an advance. Use the existing settlement option for a discount or waiver. Day book lists entries by Indian date. Receipts are net of corrections recorded that day. Staff report records gross payment actions. Invoice values reflect current totals including subsequent freight or voids. Records missing historical timestamps cannot be assigned to a day.

Only the admin can reverse an incorrect payment with a reason. The original remains visible. Record a replacement if appropriate. Returns update stock only. Refunds, credit notes, tax reporting and bank reconciliation require a separate process. This app is an operations register, not a statutory accounting package.

## Recovery

Daily checks compares invoice payments, slip allocations and stock reservations. It cannot detect an incorrect physical count. Backups run at startup, before this payment schema upgrade, and every 24 hours while running. Admin can use Back up now. npm run backup creates another verified snapshot. Automatic backup status refers to the running server process. Backups exclude sign-in sessions and contain sensitive records. Restrict access, copy off-device regularly and monitor free space. Rotation is manual.

To test restoration, use a fresh folder with a verified snapshot renamed data.db. Never copy an active database without its journal. Do not reuse WAL or SHM files with a snapshot. Check stock, open orders, receipts and balances before allowing staff to connect.

## Passwords and backup copies

New and changed passwords require at least 6 characters after trimming outer whitespace. Existing sign-ins still work. Ask staff with shorter passwords to change them. Dashboard balances use calendar days in India since invoice creation. They do not imply a credit period or overdue status.

Daily checks flags a missing local snapshot or one older than 25 hours. To enable a second copy of server backups, set BACKUP_COPY_DIR to an existing protected directory on a separate mounted device before starting the server. On Windows, set the user environment variable and reopen Start.cmd. In Docker, mount a separate destination and set the variable to its container path. The directory must already exist. Confirm the intended device is mounted.

The server verifies each second copy with SHA-256 before renaming it. Refresh Daily checks to confirm completion. A failed copy leaves the local snapshot available. Manual command-line snapshots remain local. Manage retention on both devices and test restoration regularly.

## Before going live

- Run npm test on Node 24. Tests use an in-memory database.
- On a separate trial installation receive 105 tiles with 5 damaged. Reserve 50, then add 10 more for that customer. Expect one order and 40 available.
- Print a slip for 20. Check the actual printer output. Open it on another device and release once. Expect 80 saleable, 5 damaged, 40 reserved and 40 available. Check the same slip cannot be released again.
- Generate the invoice, receive a test payment and print its receipt. Reverse it as admin. Check Day book and the customer balance.
- Restore a snapshot to a fresh directory. Verify that the records agree. Get staff to complete these steps without help.

The application does not include hosting, offline sync or off-site backup. The duplicate-request guard lasts seven days for a matching key. Browsers reuse that key on an unchanged retry after network failure in the same page session. Reloading, changing devices or deliberately submitting another entry can produce a new key. Check the history first.

## Customer statements

Open Billing, search for a customer and open their statement. Dispatches debit
the account, receipts credit it, and reversals appear as separate debits.
Select a dispatch to see quantities, rates and invoice references.
Invoicing does not add a second goods debit. Historical invoice rates are allocated
to matching order items in dispatch order. Unbilled tiles use their agreed rates.
Freight appears when billed. Payments remain linked to invoices.
Returns do not create financial credits. Record advances in the cart before confirmation.

## Maintained project files

server.js, index.html and backup.js run the application. Start.cmd starts the
real showroom. Demo.cmd and demo.js support the optional separate demo.
test.js contains regression checks. Dockerfile, docker-compose.yml and DEPLOY.md
support hosted deployment. Preserve data.db and its journals, backups, and any
demo-data you wish to keep. Do not share populated databases with source code.

## Staff and tests

See [Shift handover](HANDOVER.md) and [Drive setup](DRIVE.md). This source distribution starts without a private tile catalog or deployment configuration. Use Node 24. Run each command from the project root.

    node test.js
    node cloud/test.mjs
    node cloud/multi-user.mjs
    node cloud/backup-test.mjs
    node cloud/drive-test.mjs

Cloud tests generate a local Worker and, on first run, a private configuration. For an existing deployment, retain the original configuration and secrets outside Git. Never use a fresh installation script to update a live instance.
