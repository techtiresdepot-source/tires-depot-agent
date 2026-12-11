# Tires Depot — Agent Setup Guide

## What this is

A Node.js server that:
1. Receives messages from WhatsApp Business, Instagram DM, and Facebook Messenger via Meta webhooks
2. Queries your WooCommerce inventory in real time
3. Calculates full price breakdowns (tires + mount + valves + tax)
4. Responds using Claude AI with your business rules
5. Handles financing inquiries, delivery questions, and location

---

## Step 1 — Deploy the server (Railway — free tier)

1. Create a free account at https://railway.app
2. Click **New Project → Deploy from GitHub repo**
3. Push this folder to a GitHub repo first:
   ```bash
   git init
   git add .
   git commit -m "Tires Depot agent"
   git remote add origin https://github.com/YOUR_USER/tires-depot-agent.git
   git push -u origin main
   ```
4. In Railway, select your repo → it auto-detects Node.js and runs `npm start`
5. Go to **Settings → Networking → Generate Domain** — you get a URL like:
   `https://tires-depot-agent-production.up.railway.app`

---

## Step 2 — Set environment variables in Railway

In Railway → your service → **Variables**, add each value from `.env.example`:

| Variable | Where to find it |
|---|---|
| `ANTHROPIC_API_KEY` | console.anthropic.com → API Keys |
| `WC_CONSUMER_KEY` | WooCommerce → Settings → Advanced → REST API |
| `WC_CONSUMER_SECRET` | Same as above |
| `META_APP_SECRET` | developers.facebook.com → App → Settings → Basic |
| `META_VERIFY_TOKEN` | You choose any random string, e.g. `tires_depot_secret_2024` |
| `META_ACCESS_TOKEN` | Meta Business Suite → WhatsApp → API Setup |
| `WHATSAPP_PHONE_ID` | Meta Business Suite → WhatsApp → API Setup → Phone Number ID |

---

## Step 3 — Create Meta App and connect channels

### 3a. Create the app
1. Go to https://developers.facebook.com
2. **My Apps → Create App → Business**
3. Name it "Tires Depot Bot"

### 3b. Add WhatsApp
1. In your app dashboard → **Add Product → WhatsApp**
2. Connect your WhatsApp Business Account
3. Copy your **Phone Number ID** → paste in Railway as `WHATSAPP_PHONE_ID`
4. Copy the **Temporary Access Token** (or generate a permanent one) → `META_ACCESS_TOKEN`

### 3c. Configure the webhook
1. In your Meta App → **WhatsApp → Configuration → Webhook**
2. **Callback URL**: `https://YOUR-RAILWAY-URL.railway.app/webhook`
3. **Verify Token**: the same string you used for `META_VERIFY_TOKEN`
4. Click **Verify and Save**
5. Subscribe to: `messages`

### 3d. Add Instagram (optional)
1. In your Meta App → **Add Product → Messenger** (Instagram uses Messenger API)
2. Connect your Instagram Business account
3. Same webhook URL, subscribe to `messages` and `messaging_postbacks`

### 3e. Add Facebook Messenger (optional)
1. In your Meta App → **Messenger → Settings**
2. Connect your Facebook Page
3. Same webhook URL, subscribe to `messages`

---

## Step 4 — WooCommerce API keys

1. In WordPress Admin → **WooCommerce → Settings → Advanced → REST API**
2. Click **Add key**
3. Description: `Tires Depot Agent`
4. User: your admin user
5. Permissions: **Read**
6. Click **Generate API key**
7. Copy Consumer Key and Consumer Secret → paste in Railway variables

---

## Step 5 — Test it

Send a WhatsApp message to your business number:
```
235/85R16
```

The bot should respond with available inventory and pricing within 3–5 seconds.

---

## How the pricing works

For any tire size, the bot calculates:

```
(price × qty)
+ (mount cost × qty)      ← $25/tire standard, $35 for 385/425 sizes
+ (valve × qty)           ← $5/tire
- (discount × qty)        ← -$5/tire when mounting with us
= subtotal
+ (subtotal × 7%)         ← FL sales tax
= TOTAL
```

Free delivery for all Miami-Dade County orders.

---

## Financing partners

The bot knows about all 4 financing options:
- Snap Finance
- Acima  
- American First Finance
- Koalafi

When a customer asks about financing, the bot explains all options and mentions no credit is required.

---

## Conversation languages

The bot automatically responds in Spanish or English depending on what language the customer uses.

---

## Support

If you need help with the setup, contact your developer or reach out to:
- Anthropic docs: https://docs.anthropic.com
- Meta webhook docs: https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks
- WooCommerce REST API: https://woocommerce.github.io/woocommerce-rest-api-docs

## Delta Truck Parts inventory

Delta uses a separate catalog. When a new Apple Numbers inventory arrives by email, save the attachment privately and use the inventory's effective date, not the email or download date. The importer expects one table with the headers `Inventory`, `On Hand`, and `Sales Price`.

Install `numbers-parser` in the environment running the importer. Then run:

```sh
python3 scripts/import-delta-inventory.py /path/inventory.numbers /private/path/delta-catalog.json --as-of YYYY-MM-DD
```

Review the reported product count and entries with missing stock or price. Store the output outside the repository in private storage. The importer replaces the previous snapshot only after reading and validating the input.

Set `DELTA_INVENTORY_PATH` to the private JSON path to enable routing on WhatsApp. Before quoting, set `DELTA_INVENTORY_MAX_AGE_DAYS` to the agreed freshness limit and `DELTA_INVENTORY_CURRENCY` to the confirmed currency code. Without those settings the bot can identify parts but cannot quote an unverified price. Tires Depot continues to use WooCommerce.

The WhatsApp greeting identifies both companies. If the catalog file is unavailable, it asks to verify Delta stock and prices. The approved snapshot can remain active until it is replaced by setting `DELTA_INVENTORY_VALIDITY=until-replaced` explicitly. Leave this setting unset to require a maximum age.

In Railway, attach a persistent volume mounted at `/delta-inventory` and set `DELTA_INVENTORY_PATH=/delta-inventory/delta-catalog.json`. The authenticated `scripts/update-delta-inventory.sh` helper validates the local workbook, keeps a dated copy in the volume, updates the active file, and downloads it to verify byte-for-byte integrity. This updates the data without a code deploy.

## Facebook and Instagram private messages

The two businesses share one WhatsApp contact number, but the inbound webhook must identify the social account that received the message. The account IDs and sending credentials are configured in Railway:

| Brand | Facebook Page ID | Linked Instagram account ID | Page access token |
| --- | --- | --- | --- |
| Tires Depot | `META_TIRES_PAGE_ID` | `META_TIRES_INSTAGRAM_ID` | `META_TIRES_PAGE_ACCESS_TOKEN` |
| Delta Truck Parts | `META_DELTA_PAGE_ID` | `META_DELTA_INSTAGRAM_ID` | `META_DELTA_PAGE_ACCESS_TOKEN` |

Use one Page access token per brand. Configure Meta webhooks for the `messages` field for each channel. Facebook requires the app's Messenger permissions. Instagram here uses a professional account linked to the corresponding Facebook Page and requires the Instagram messaging permission. The bot skips unknown, mismatched, and unconfigured accounts. Keep the WhatsApp access token separate. Verify each channel with an inbound message to its own account before relying on automated replies.
