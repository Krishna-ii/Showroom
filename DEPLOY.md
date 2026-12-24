# Deploy (any small Linux VPS, about 1 GB RAM)

1. Point a domain name (A record) at the server's IP.
2. Install Docker on the server, copy this folder to it.
3. Create `.env` next to docker-compose.yml:

       DOMAIN=erp.yourshop.com
       ADMIN_PW=replace-with-your-own-unique-long-password

4. Run `docker compose up -d`. HTTPS certificates are issued automatically by Caddy.
5. Open https://erp.yourshop.com, log in as admin, create the other users in the Team tab.

Optional additional backup (the app already snapshots every 24 hours):

    0 2 * * * docker compose -f /path/to/docker-compose.yml exec -T app node backup.js /data/backup-$(date +\%F).db

Copy the /data backups off the server regularly. Update: copy new files, run `docker compose up -d --build`.

No Docker? Install Node 24, run `ADMIN_PW=your-strong-password PORT=3000 node server.js` under systemd or pm2, and put Caddy or nginx in front for HTTPS.

Keep the server accessible only to approved staff through a private network or access-controlled HTTPS gateway. Restrict the host firewall accordingly. Never expose port 3000 directly to the internet. Keep .env and the database out of source control. One server process should own the database. Monitor storage, access logs and backup failures. Verify your actual domain, certificate, firewall and device connectivity before using real customer data.

## Google Drive backups
See DRIVE.md for setup, updates and recovery. Use the normal configuration for Drive.
