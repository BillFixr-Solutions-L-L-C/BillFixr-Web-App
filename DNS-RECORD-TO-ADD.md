# One DNS record to add for billfixr.com

Please add the single record below to the DNS zone for **billfixr.com**.

It lets us see when a hospital opens one of the letters we send on a
customer's behalf. Nothing else changes: no new mailbox is needed, no
email address changes, and the addresses we already send from
(`notifications@billfixr.com` and `advocate@billfixr.com`) keep working
exactly as they do today.

## The record

| Field | Value |
|---|---|
| **Type** | `CNAME` |
| **Name / Host** | `track` |
| **Value / Points to / Target** | `links2.resend-dns.com` |
| **TTL** | Leave as the default (or 3600) |
| **Proxy / CDN** | Off, if your panel offers it |

That is the whole change. One record.

### If the Name field looks wrong

Registrars disagree about this box. Some want just the short name and
some want the whole thing:

- `track`
- `track.billfixr.com`

Both mean the same address. Use whichever form your panel already uses
for the existing records — if the other records show short names like
`send`, use `track`.

**Please do not add a trailing dot or the word `www`.** The finished
address must be exactly `track.billfixr.com`.

## Please do not change anything else

The zone already has three records we rely on for sending email. If any
of these are edited or removed, our email stops working:

- `resend._domainkey` (TXT)
- `send` (MX)
- `send` (TXT)

Leave all three exactly as they are.

## A warning about checking your work

This zone has a **wildcard `*` A record**. Because of it,
`track.billfixr.com` will appear to work whether or not you added the
record correctly — a lookup will return an answer either way. So please
**do not use a DNS lookup to confirm it**; it will mislead you.

We check it from our email provider's side instead, which reads the
record directly. Just tell us when you have added it and we will confirm
within a few minutes.

## What happens next

1. You add the record above.
2. You tell us it is in.
3. We confirm our provider can see it, and switch the feature on.

If anything in your control panel does not match what is written here,
please ask before changing it rather than guessing — one wrong edit in
this zone can stop all BillFixr email.
