# WhatsApp tracking setup checklist

Follow these steps to turn on **Opened, Not opened, Replied and Not delivered** for WhatsApp campaigns.
The app side is ready: the webhook at `https://own-whatsapp.vercel.app/api/webhook` is live and waiting for your values (checked 8 Dec 2026).

Takes about 30–45 minutes, plus waiting for template approval.
You enter every token and secret yourself; never paste them into chat.

---

## What you'll collect

| # | Item | Where it comes from | Where it goes |
|---|---|---|---|
| A | **Phone number ID** (long number, not the phone number) | Meta app → WhatsApp → API Setup | Setup page → WhatsApp settings |
| B | **Access token** (starts with `EAA…`) | Meta app → WhatsApp → API Setup → Generate access token (24 h); permanent one in Part 4 | Setup page → WhatsApp settings |
| C | **Callback URL** = `https://own-whatsapp.vercel.app/api/webhook` | Fixed (also shown on the Setup page) | Meta app → WhatsApp → Configuration → Webhook |
| D | **Verify token** | Setup page → "Delivered & read tracking" box (the app makes it for you) | Meta app → WhatsApp → Configuration → Webhook |
| E | **App secret** | Meta app → App settings → Basic → Show | Setup page → "Delivered & read tracking" box |

---

## Part 1 – Meta app (once)

- [ ] Log in at <https://developers.facebook.com> → **Get started** (confirm phone and email).
- [ ] **My Apps → Create app** → use case **Connect with customers through WhatsApp** → name it `NexGrowth Sender` → pick or create your business portfolio.

## Part 2 – Connect sending (Cloud API)

- [ ] In the app: **WhatsApp → API Setup**. Copy **A (Phone number ID)** for the test number shown under *From*.
- [ ] Click **Generate access token** → copy **B**.
- [ ] Under *To*, add your own WhatsApp number and enter the code Meta sends (the test number can message up to 5 numbers).
- [ ] Log in to <https://own-whatsapp.vercel.app> as admin → **Setup** → *WhatsApp settings* → paste **A** and **B** → **Save & check**. It should say the connection works.
- [ ] Still on Setup, **Send a test message** to your own number.

## Part 3 – Turn on tracking (webhook)

- [ ] On the Setup page, open **Delivered & read tracking**. Copy the **Callback URL (C)** and **Verify token (D)**.
- [ ] Meta app → **WhatsApp → Configuration → Webhook → Edit** → paste C and D → **Verify and save**.
      (If it fails: check the token was copied whole, with no spaces.)
- [ ] Under **Webhook fields → Manage**, subscribe to **messages**. This one field brings in delivered/read updates *and* replies.
- [ ] Meta app → **App settings → Basic** → **Show** next to *App secret* → copy **E**.
- [ ] Back on the Setup page → paste **E** in *Delivered & read tracking* → **Save**.
- [ ] Setup's status list should now show **Delivered & read tracking ✓**.

## Part 4 – Make it last (do soon after Part 2, the first token dies in 24 h)

- [ ] **Business settings → Users → System users → Add** (role Admin).
- [ ] Assign assets: your app (full control) and your WhatsApp account (full control).
- [ ] **Generate new token**: choose your app, expiry **Never**, tick `whatsapp_business_messaging` and `whatsapp_business_management`.
- [ ] Setup page → WhatsApp settings → paste it in the **token box only** → **Save & check**.

## Part 5 – Templates (needed to message people who haven't written to you in 24 h)

- [ ] WhatsApp Manager → **Message templates → Create template** → category *Marketing* or *Utility*.
- [ ] Text with blanks, e.g. `Hi {{1}}, our {{2}} offer ends Sunday.` (add an image header if you want a picture).
- [ ] Submit and wait for approval (minutes, up to a day).
- [ ] In the app: **Send → Automatic → Approved template**, enter the template name and language (`en` / `en_US`).

## Part 6 – Your own business number (when you're ready to go beyond 5 test numbers)

- [ ] WhatsApp Manager → Phone numbers → **Add phone number** → verify by SMS or call.
      The number can't be in use on the WhatsApp or WhatsApp Business app at the same time.
- [ ] Put its **Phone number ID** on the Setup page → **Save & check**.
- [ ] Add a payment method in WhatsApp Manager → Payment settings (template messages are charged per message).

---

## Check it works

1. Make a campaign with **just your own number**, start it, and open the message on your phone.
2. Reply "hi" to it.
3. Open the campaign's **📊 Performance** → **↻ Refresh**. You should see **Opened 1** and **Replied 1**.
4. **⬇ Download report (Excel)**: the *Opened* and *Replied* sheets list you, with your reply text.

Quick status check from any computer (no login needed):

```powershell
(Invoke-RestMethod https://own-whatsapp.vercel.app/api/config) | Select-Object apiConfigured, deliveryTracking
```

Both should say `True`.

## Good to know

- Only messages sent **after** tracking is on get Opened/Replied. Earlier runs stay as "Sent".
- Read only shows for people who have read receipts on in WhatsApp; a reply still counts as opened.
- Anyone who replies **STOP**, **UNSUBSCRIBE** or **OPT OUT** is added to the do-not-contact list automatically.
- Manual mode (WhatsApp Web links) can never be tracked; only messages sent by the app through the Cloud API can.
