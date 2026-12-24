# Showroom shift handover

Use individual logins. Practise with synthetic data in an isolated demo only. Never enter test transactions in the live shop.

| Role | What to do | What to check before handing off |
| --- | --- | --- |
| Sales | Find the customer and correct project. Quote rates or add tiles to the cart. Confirm quantities and rates with the customer. | Wait for Cart saved. A quote holds no stock. Check reserved quantities and shortages after confirmation. |
| Reception | Match the customer, order and reserved designs. Create the dispatch slip for the agreed quantity. | Give the slip number to the godown. Check open slips before issuing another. |
| Godown | Match the physical goods and paper slip. Record transport and actual quantities, then release once. | For a partial load, verify what left and what remains. Stop if the slip, vehicle or quantities disagree. |
| Accounts | Invoice delivered goods. Match freight and record only money received. | Check the receipt and outstanding balance. Keep balance pending for partial payment. A settlement discount can waive all remaining invoiced dues for the customer. |
| Admin | Review shortages, open slips, unbilled deliveries, Day book totals and staff access. | Match cash and bank separately. Check backup health and resolve exceptions before closing. |

## Exceptions

- After a timeout, refresh and find the existing order, slip, invoice or receipt before retrying. Report the reference, role, time and error to admin. Never send passwords or keys.
- For a cancellation, check open slips and delivered quantities first. Escalate any mismatch to admin before changing reservations.
- Sales or admin records returned tiles against the delivered design with reason and condition. Accounts must review any credit separately. A stock return issues no refund.
- In Daily checks, verify Drive connected, a recent successful Last check and no failure warning. Last backup may be older when nothing changed. If a check is stale or failed, alert admin to review Drive access, space and schedule. Avoid repeated manual backups.
- Keep the recovery key offline and separate from backup files. Only an authorised admin should test a restore to a new isolated database.

For screen-by-screen notes see [the counter guide](STAFF-GUIDE.txt).
