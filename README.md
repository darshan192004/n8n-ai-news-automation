# n8n AI News Automation (Free, no credit card)

Sends an AI/Tech news briefing to Telegram:
- **Scheduled:** 3 times/day at **8:00 AM, 12:00 PM, 5:00 PM IST**
- **On-demand:** send `/news` to your Telegram bot anytime

Runs on **Cloudflare Workers** (free tier, no credit card required).

## How it works

1. Fetches latest AI/tech RSS (TechCrunch AI, The Verge AI, Hacker News, VentureBeat AI, ArXiv cs.AI)
2. Filters last 24 hours, strips HTML, dedupes, keeps top 15
3. Summarizes via OpenRouter (`openai/gpt-4o-mini` by default)
4. Sends digest to Telegram

## Deploy (Cloudflare Dashboard, no card)

1. Sign up (free): https://dash.cloudflare.com/sign-up
2. Go to **Workers & Pages** → **Create** → **Create Worker** → name it `n8n-ai-news-automation` → **Deploy**.
3. Click **Edit code** → replace contents with [`worker.js`](./worker.js) from this repo → **Deploy**.
4. Add secrets: **Worker → Settings → Variables and Secrets** → Add:
   - `OPENROUTER_API_KEY` = your OpenRouter API key (**Secret**)
   - `TELEGRAM_BOT_TOKEN` = your Telegram bot token (**Secret**)
   - `TELEGRAM_CHAT_ID` = your Telegram chat id (**Secret/Text**, e.g. `743724530`)
   - `WEBHOOK_SECRET` = a long random string you choose (**Secret**)
   - (optional) `OPENROUTER_MODEL` = `openai/gpt-4o-mini`
5. Add cron schedules: **Worker → Settings → Triggers → Cron Triggers** → add:
   - `30 2 * * *`  (08:00 AM IST)
   - `30 6 * * *`  (12:00 PM IST)
   - `30 11 * * *` (05:00 PM IST)
6. Set Telegram webhook (run once, replace placeholders):
   ```bash
   curl "https://api.telegram.org/bot<YOUR_BOT_TOKEN>/setWebhook?url=https://<YOUR-WORKER>.workers.dev/telegram/<WEBHOOK_SECRET>"
   ```
   Expected response: `{"ok":true,"result":true,"description":"Webhook was set"}`

## Test

- Send `/news` to your bot in Telegram → it should reply with "Fetching..." then the digest.
- Or open `https://<YOUR-WORKER>.workers.dev/run?secret=<WEBHOOK_SECRET>` in a browser.
- Health check: `https://<YOUR-WORKER>.workers.dev/health`

## Notes

- **Rotate exposed keys** before deploying (do not reuse keys shared in chats/logs). Create a new OpenRouter key and regenerate the Telegram bot token via @BotFather.
- Scheduled runs that find no fresh items stay silent (no spam). Manual `/news` will reply even if empty.
- The bot only responds to the configured `TELEGRAM_CHAT_ID`.
- To change sources/schedule, edit `worker.js` / cron triggers.

## Local n8n workflow

The original n8n workflow is in [`n8n/workflow-news-briefing.json`](./n8n/workflow-news-briefing.json) for local/self-hosted use.
