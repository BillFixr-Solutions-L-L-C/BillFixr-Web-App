# One DNS record to add for billfixr.com

Please add the single record below to the DNS zone for **billfixr.com**.

It is the tracking record our email provider asks for, and it is the
last one outstanding — the domain currently shows as partly verified
because of it. Nothing else changes: no new mailbox is needed, no email
address changes, and the addresses we already send from
(`notifications@billfixr.com` and `advocate@billfixr.com`) keep working
exactly as they do today.

## The record

| Field | Value |
|---|---|
| **Type** | `CNAME` |
| **Name / Host** | `track` |
| **Value / Points to / Target** | `links2.resend-dns.com.` |
| **TTL** | 1 min is fine (same as the existing records) |
| **Proxy / CDN** | Off, if your panel offers it |

That is the whole change. One record.

### The trailing dot matters in this panel

Every CNAME already in this zone ends with a dot:

```
rp.postal.businessidentity.llc.
key1.dkimroot.purelymail.com.
fde0ef7fadcab1bb.vercel-dns-017.com.
```

So this panel expects the full address with the dot on the end, and the
new record should match:

```
links2.resend-dns.com.
```

**If you leave the dot off**, a panel like this one usually treats the
value as a name inside your own domain and quietly saves
`links2.resend-dns.com.billfixr.com`, which points nowhere. If it
refuses to save at all, the missing dot is the first thing to try.

(An earlier version of this note said not to use a trailing dot. That was
wrong for this panel — please use the dot, matching the records above.)

### If the Name field looks wrong

Registrars disagree about this box. Some want just the short name and
some want the whole thing:

- `track`
- `track.billfixr.com`

Both mean the same address. The existing records in this panel use short
names, so **`track`** is the one to use here. The finished address must
be exactly `track.billfixr.com`.

### "But that address already works"

It looks like it does. Right now:

```
track.billfixr.com  ->  66.223.49.89
```

That is **not** a real record. This zone has a wildcard `*` entry that
answers for every name nobody has defined, so made-up names answer too:

```
anything-at-all.billfixr.com  ->  66.223.49.89
```

So "it already resolves" is not a reason to skip this record. A real
CNAME always wins over the wildcard, so adding it takes effect
immediately — but it also means a plain lookup cannot tell you whether it
worked. Check the record type specifically:

```
nslookup -type=CNAME track.billfixr.com 8.8.8.8
```

Right answer: `track.billfixr.com canonical name = links2.resend-dns.com`.
If you still get an IP address and no "canonical name" line, the record
has not saved.

## Please do not change anything else

The zone already has three records we rely on for sending email. If any
of these are edited or removed, our email stops working:

- `resend._domainkey` (TXT)
- `send` (MX)
- `send` (TXT)

Leave all three exactly as they are.

## How we confirm it

We check it from our email provider's side, which reads the record
directly rather than through a lookup. Just tell us when you have added
it and we will confirm within a few minutes.

## What happens next

1. You add the record above.
2. You tell us it is in.
3. We confirm our provider can see it, and switch the feature on.

If anything in your control panel does not match what is written here,
please ask before changing it rather than guessing — one wrong edit in
this zone can stop all BillFixr email.
