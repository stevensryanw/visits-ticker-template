# Visits ticker Worker

A Cloudflare Worker that collects 24-hour and 7-day visits, and AI crawler requests, for the sites in your Cloudflare account. A small desk display reads them.

Set it up from the display's setup page: hold one button for 10 seconds and scan the code. The page gives you the two values that Cloudflare asks for:

- `CF_API_TOKEN`: a read-only token (Zone Read and Analytics Read, for all zones).
- `DEVICE_KEY`: the key made by your display. Requests without it are refused.

You choose the websites and time zone on the display's setup page afterwards.
