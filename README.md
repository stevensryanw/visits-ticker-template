# Visits ticker Worker

A Cloudflare Worker that collects visits and AI crawler requests for the sites in your Cloudflare account: the last 24 hours and 7 days, and saved daily totals for up to 90 days. A small desk display reads them.

Set it up from the display's setup page: hold one button for 10 seconds and scan the code. The page gives you the two values that Cloudflare asks for:

- `CF_API_TOKEN`: a read-only token (Zone Read and Analytics Read, for all zones).
- `DEVICE_KEY`: the key made by your display. Requests without it are refused.

You choose the websites and time zone on the display's setup page afterwards.

## License

[MIT](LICENSE)
