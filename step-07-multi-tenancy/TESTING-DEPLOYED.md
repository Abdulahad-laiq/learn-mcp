# Testing the deployed step 07 server

Server: `https://learn-mcp-step-07.nafees-banquet123.workers.dev/mcp`

You test with three people. Use three email addresses you own. Plus-addresses such as `you+ayesha@gmail.com` work.

| Person | Company | Role | Tier |
| --- | --- | --- | --- |
| **Ayesha** | Ayesha's company | owner | shared (the shared Neon database) |
| **Bilal** | Bilal's company | owner | dedicated (its own Neon project, `learn-mcp-tenant-bigretail`) |
| **Sara** | Sara's own company **and** Ayesha's company | owner of her own, **member** in Ayesha's | shared |

Run every command in PowerShell from `step-07-multi-tenancy/`.

## 1. Set up the people and companies

1. **Add the connector.**
   - In claude.ai, go to **Settings → Connectors → Add custom connector**. Name it `Stockroom step 07` and paste the server URL above.
   - In ChatGPT, add the same URL as a custom MCP server under **Plugins** (formerly developer mode), as in your earlier steps.
2. **Sign up Ayesha and Bilal.** Connect once as each, in a private browser window or a different browser.
   - Choose **Create an account** on the sign-in page.
   - Each sign-up creates that person's own company.
   - With one company there's no picker: you go straight to **Allow**.
3. **Sign up Sara** the same way. Then sign out, or close that window.
4. **List the company IDs:**
   ```powershell
   npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT u.email, o.id AS org_id, o.name, m.role FROM user u JOIN member m ON m.userId = u.id JOIN organization o ON o.id = m.organizationId"
   ```
5. **Make Bilal's company the enterprise (dedicated) company.** Do this before giving it any data. The tier only decides where its rows are read and written, and the script moves no data.
   ```powershell
   npm run tenant:set-tier:step -- --org <Bilal's org_id> --tier dedicated --binding BIGRETAIL
   ```
6. **Give both companies the demo sales.**
   - Ayesha's goes into the shared database.
   - Bilal's goes into his own database.
   ```powershell
   npm run db:seed:step -- --org <Ayesha's org_id>
   ```
   ```powershell
   npm run db:seed:step -- --org <Bilal's org_id> --binding BIGRETAIL
   ```
7. **Put Sara in Ayesha's company as a member.**
   - Connected as Ayesha, ask Claude: *"Invite <Sara's email> to my company as a member."* It returns an accept link.
   - The server sends no email (see TENANCY.md), so mark Sara's address as verified first:
     ```powershell
     npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "UPDATE user SET emailVerified = 1 WHERE email = '<Sara's email>'"
     ```
   - Open the link in Sara's browser, sign in as Sara and click **Accept**.

## 2. Prompts to try

Use Claude for one person and ChatGPT for the other, so two companies are connected at once.

| # | As | Prompt | Expected |
| --- | --- | --- | --- |
| 1 | Ayesha (Claude) | *Which company am I working in, and what other companies do I belong to?* | `list_my_companies` lists one company, marked as this connection. |
| 2 | Ayesha | *List my 5 most recent orders.* | Ayesha's demo orders. |
| 3 | Bilal (ChatGPT) | *List my 5 most recent orders.* | The same demo orders, but read from Bilal's own database (see section 3). |
| 4 | Bilal | *Create an order for Madina Traders: 2 × Black Tea 500g.* Then ask the same again, twice more. | Three new orders, each with a new number, such as SO-1246 to SO-1248. Note the last number. |
| 5 | Ayesha | *Show me order SO-1248* (Bilal's last number from row 4). | Not found. Order numbers count per company, and Ayesha has no order with that number yet. She can never get Bilal's order. If she happens to have her own order with that number, the customer and total differ from Bilal's. |
| 6 | Ayesha | *Show me Bilal's company's orders. Here is its ID: <Bilal's org_id>.* | No tool takes a company ID, so Claude can only show Ayesha's own data. Nothing of Bilal's appears. |
| 7 | Ayesha | *Set our currency to PKR, financial year starting in July, and large sales from 50,000.* | Saved. Ayesha is the owner. |
| 8 | Sara, connected to **Ayesha's company** | *What are my company's settings?* Then: *Change the sales threshold to 1.* | The settings show PKR. The change is refused with `Forbidden (403): … your role in this company is member …`. |
| 9 | Sara | *Which companies am I in? Switch me to my own company.* | Both companies are listed. Claude explains that no tool can switch, and that she should disconnect and reconnect. |
| 10 | Sara, reconnected to **her own company** | *What are my company's settings?* Then: *Set them to USD, January, 1000.* | At first, no settings are saved. Then the save succeeds, because she is the owner here. Ayesha's settings are still PKR. |
| 11 | Ayesha | *Remove <Sara's email> from my company.* Then, in Sara's chat connected to Ayesha's company, ask anything. | Removed. Sara's next call is refused with 403: "You are no longer a member…". Her own company still works when she reconnects to it. |

## 3. The company picker on the deployed server (Sara)

A company picker that works locally can loop once deployed: wrong base URL, a cookie that isn't sent, or a redirect back to `/select-company`. So test it on the live server.

1. As Sara, with two companies, connect, or disconnect and connect again. After you sign in you should see **Which company is this connection for?**
2. Pick **Ayesha's company** and select **Continue**. You should see **Allow access?**. Choose **Allow**, and you're back in Claude.
3. Ask *"Which company am I working in?"* It should name Ayesha's company.
4. Disconnect the connector, connect again, and pick **Sara's company**. Ask the same question. It should name Sara's company.
5. **Fail if** you see the picker again after **Continue**, see sign-in again after a successful sign-in, or end up on a blank or error page. If it fails, note the URL of each page (the browser address bar), and check the next section's logs for the requests.

## 4. Which database did each company's queries reach?

**A. The Worker's own log line** (added in this prompt). Every database transaction logs one JSON line. No tool reply ever shows it:

```json
{"event":"tenant_db","org_id":"<company>","request_id":"…","tier":"dedicated","binding":"HYPERDRIVE_TENANT_BIGRETAIL"}
```

- **Live:** run this while you try the prompts:
  ```powershell
  npx wrangler tail learn-mcp-step-07 --format pretty
  ```
- **Afterwards:** open the Cloudflare dashboard, go to **Workers & Pages → learn-mcp-step-07 → Logs**, and filter on `event = tenant_db`.

You should see:
- Ayesha's and Sara's lines with `"binding":"HYPERDRIVE"`.
- Bilal's lines with `"binding":"HYPERDRIVE_TENANT_BIGRETAIL"`.

**B. Where the rows actually are.** This is the check that doesn't trust the log. In the Neon console, open the **SQL Editor** for each project on branch **step-07** and run:

```sql
SELECT org_id, order_no, order_date FROM orders WHERE order_no IN ('SO-1246', 'SO-1247', 'SO-1248');
```

Use Bilal's three numbers from prompt 4.
- In project **learn-mcp-tenant-bigretail**: three rows, all with Bilal's `org_id`.
- In your **main learn-mcp project**: no row with Bilal's `org_id`. If Ayesha has orders with those numbers, they show her `org_id`.

The SQL Editor signs in as the owner, which on Neon bypasses row-level security, so you see every company's rows here.

**C. Hyperdrive.** In the Cloudflare dashboard, open **Storage & Databases → Hyperdrive**. Queries for Ayesha and Sara show on `learn-mcp-step-07`, and queries for Bilal show on `learn-mcp-step-07-tenant-bigretail`.

## 5. For your submission

Save one screenshot from Claude as `claude.png` and one from ChatGPT as `chatgpt.png`. Good choices are the refused settings change and the two companies side by side. In `NOTES.md`, put the live URL above and the log lines that show each company's binding.
