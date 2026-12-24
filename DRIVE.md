# Google Drive backups for Showroom

Set SHOWROOM_WORKER in Command Prompt to the exact deployed Worker name before connecting or updating. Confirm the hourly cron is configured in your private wrangler.jsonc. New builds generate it automatically. Keep the recovery key offline and never commit OAuth files.

1. Sign in to https://console.cloud.google.com/ with the owner account. Create or select a dedicated project and enable Google Drive API under APIs & Services.
2. Configure Google Auth Platform branding and audience. Use the drive.file scope. For a single permanent owner, use Personal mode on a new project. Otherwise choose External. Move out of Testing before connecting for long-term access. Testing tokens may expire after seven days.
3. Under Clients create a Desktop app OAuth client and download the client JSON outside the project. Keep it private.
4. With Node 24 and Wrangler signed in to the showroom account, run Connect-Drive.cmd. Drag the client JSON into the prompt and approve Google access. Copy the recovery key to secure offline storage. Keep the original Cloudflare PEPPER separately for account recovery. The wizard sets DRIVE_CONFIG as a Worker secret and deploys the current project.
5. Open Admin → Daily checks → Back up now. Verify the encrypted file in the private Showroom Backups folder and run the restore check below. Check again after the next hour. A successful check with no changes creates no new incremental file.

Use Update-Live.cmd for future Drive updates.  Hourly checks run on the hour in India. The first run each Sunday starts a new chain. Cleanup moves unneeded files to trash in batches while preserving dependencies for 48 hours of changes, 30 days of daily points and the latest 12 months with backups. Dependencies and Drive trash can consume additional space. Keep the folder private and check available storage regularly.

## Recovery drill

Download and extract the complete folder to a private directory, preserving filenames. An encrypted copy from Daily checks is self-contained. Use a new output filename and the original recovery key. From the project directory run

    node cloud/restore.mjs "C:\Recovery" "LATEST_FILENAME.json.enc" "C:\Recovery\verified.db" "%LOCALAPPDATA%\ShowroomCloud\%SHOWROOM_WORKER%.recovery-key"

Run this command in Command Prompt and replace LATEST_FILENAME.json.enc with the exact filename. The utility checks authentication, hashes, SQLite integrity and foreign keys. Protect the resulting plaintext file. Confirm order counts, inventory, invoices and receipts before any recovery. Sessions are excluded. This utility creates a local database and never overwrites live Cloudflare data.
