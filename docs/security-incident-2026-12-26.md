# Security incident report: abuse of the shared proxy

Published by [Harsh Raj](https://github.com/harshraj001) on 26 December 2026. All times are India time (UTC+5:30). This report is also [on the website](https://cors-ninja.project67.qzz.io/incident).

| | |
|---|---|
| **Status** | Resolved. The shared proxy was closed on 26 December 2026. |
| **Severity** | High |
| **Type** | Open proxy abuse ([CWE-441](https://cwe.mitre.org/data/definitions/441.html), unintended proxy) |
| **Period** | 24 December, late evening, to 26 December 2026, about 08:45 |
| **Affected service** | The shared proxy at cors-ninja.project67.qzz.io |
| **Affected versions** | All versions before 3.0.0, including copies that other people run |
| **Fixed in** | 3.0.0 |

## Summary

CORS Ninja ran a public proxy that fetched any address for anyone, without signing up. Attackers used it to send traffic to other companies' systems, so those systems saw the proxy instead of the attackers.

About 230,000 requests went through it in the busiest 24 hours. They included automated requests to the sign-in and card payment systems of a bank, and to the admin area of a rewards site. The traffic also used up the daily limit of the Cloudflare account behind CORS Ninja, which took its websites offline.

The shared proxy is permanently closed. There is no sign that CORS Ninja's own accounts or code were accessed.

## Required action

- **If you run your own copy from before version 3.0.0, [update it now](../proxy/README.md#update-from-version-2).** It has the same weakness.
- **If you sent a real password or key through the shared proxy, replace it.** Cloudflare's logs keep the address of each request for about three days, and they were read during this investigation.
- **If your app used the shared proxy, [deploy your own copy](../README.md#run-your-own).** The shared one refuses every request.

## Impact

### Systems targeted through the proxy

| Target | Requests, about | Activity |
|---|---|---|
| A bank | 40,000 | Automated requests to sign-in, sign-up and card payment systems |
| A rewards site | 57,500 | Attempts to reach the admin area and password reset |
| A platform for company board papers | 9,800 | Trying addresses for documents, users and reports |
| Two payment companies | 24,000 | Creating payment links and payment results. One of the two sources mainly called test servers, so it may have been a security test |
| A company VPN | 110 | Sign-in attempts with a user name and password |
| A public web archive | 84,000 | Bulk download of public data. Not an attack, but a large part of the traffic |

Many of these requests were refused, and some got a success reply. The logs keep addresses and reply codes, not contents, so it's not known whether any attack worked.

### CORS Ninja

- **Availability:** the website and another site on the same Cloudflare account went offline at about 08:45 on 26 December.
- **Accounts and code:** no sign of unauthorised access. The attackers used a public feature.

## Timeline

![Bar chart of requests every 24 minutes. Traffic stays low until about 5 in the morning, then jumps to between 20,000 and 40,000 for most of the time from 6 to 8:30.](security-incident-2026-12-26.svg)

| Time | Event |
|---|---|
| 24 Dec, late evening | A first source starts sending payment requests to a payment company. It stops the next afternoon, after about 12,000. |
| 25 Dec, 22:00 | The first of three new sources appears. The second follows an hour later. |
| 26 Dec, 04:23 | The third source appears. Nearly all of its requests are for the bank. |
| 06:10 to 08:34 | Peak of the attack. All three sources run at once, with up to about 31,000 requests in 15 minutes. |
| About 08:45 | Cloudflare stops all traffic to the account. It counts 200,533 requests that day, against a free limit of 100,000. |
| About 20:40 | The investigation starts. The logs show the cause. |
| About 20:50 | The proxy is blocked for everyone. Tests at 20:52 confirm it. |

## Root cause

The proxy was open by design. It accepted requests from anyone and sent them to any public address. Its safety rules, such as refusing private networks and dropping cookies, protected the proxy and its users, but not the sites it was pointed at.

### Contributing factors

- **A limit in the wrong place.** Each address could make 60 requests a minute, but refused requests still counted towards the account's daily limit.
- **No alerts.** Nothing reported the unusual traffic.
- **A shared limit.** Every site on the account depends on the same daily limit.

## Detection

The incident was found because the websites were offline, not through monitoring. The investigation started about 12 hours after they went offline.

## Response

- **Containment:** a Cloudflare firewall rule refuses every request to the shared proxy before any code runs.
- **Investigation:** three days of Cloudflare logs were reviewed to find the sources, the targets and the extent.
- **Removal:** the proxy and its test tool were taken off the website, which now has no code behind it.

## Corrective actions

| Action | Status |
|---|---|
| Close the shared proxy permanently | Done |
| Remove the proxy and the test tool from the website | Done |
| Only call sites the owner lists, and check the list again at every redirect (version 3.0.0) | Done |
| Refuse every request in a new copy until its owner fills in that list (version 3.0.0) | Done |
| Stop showing the proxy's settings to everyone (version 3.0.0) | Done |

## Lessons learned

- **A public proxy needs a list of sites it may call.** Checking which page a request comes from isn't enough, because scripts can fake that.
- **Unwanted traffic has to be stopped before it reaches the code.** On your own domain, a [Cloudflare rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) can do that.
- **An experiment shouldn't share its limit with sites that matter.** Every Worker on a free Cloudflare account uses the same 100,000 requests a day.

## What this report leaves out

The names of the targeted companies and the addresses of the sources are withheld. The sources were rented servers and a VPN, so their addresses don't show who was behind them.

## Contact

Questions or corrections: [open an issue](https://github.com/harshraj001/Cors-Ninja/issues).
