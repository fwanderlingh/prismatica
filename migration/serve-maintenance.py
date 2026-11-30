#!/usr/bin/env python3
"""Serve one static maintenance page while the application is stopped.

Python 3.8+, standard library only. Prints a plan unless --execute is supplied.
Read migration/README.md before use. No files are served by request path.
"""

import argparse
import datetime
import html
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys


def positive_integer(value):
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("Use a positive integer.") from None
    if number < 1:
        raise argparse.ArgumentTypeError("Use a positive integer.")
    return number


def end_time(value):
    try:
        date = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise argparse.ArgumentTypeError("Use an ISO date/time with an offset, such as 2027-01-15T18:00:00+01:00.") from None
    if date.tzinfo is None or date.utcoffset() is None:
        raise argparse.ArgumentTypeError("Include the timezone offset, such as +01:00 or Z.")
    return date.astimezone(datetime.timezone.utc)


def page_content(ends_at, message=""):
    page = Path(__file__).with_name("maintenance.html").read_text(encoding="utf-8")
    estimate = ""
    if ends_at is not None:
        timestamp = html.escape(ends_at.isoformat(), quote=True)
        display = html.escape(ends_at.strftime("%d/%m/%Y %H:%M UTC"))
        estimate = (
            '<p class="estimate"><strong>Expected to be available again</strong>'
            '<time datetime="' + timestamp + '">' + display + '</time>'
            '<small>This is an estimated completion time.</small></p>'
        )
    extra_message = '<p class="customMessage">' + html.escape(message) + '</p>' if message else ""
    return page.replace("<!-- EXPECTED_RETURN -->", estimate).replace("<!-- CUSTOM_MESSAGE -->", extra_message).encode("utf-8")


def maintenance_handler(page, retry_after, ends_at):
    api_body = json.dumps({
        "error": "PRISMATICA is temporarily unavailable for planned maintenance.",
        "maintenance": True,
        "endsAt": ends_at.isoformat() if ends_at is not None else None,
    }).encode("utf-8")

    class MaintenanceHandler(BaseHTTPRequestHandler):
        server_version = "PrismaticaMaintenance"
        sys_version = ""

        def setup(self):
            super().setup()
            self.connection.settimeout(10)

        def respond(self):
            path = self.path.partition("?")[0]
            is_api = path == "/api" or path.startswith("/api/")
            body = api_body if is_api else page
            self.close_connection = True
            self.send_response(503)
            self.send_header("Content-Type", "application/json; charset=utf-8" if is_api else "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Retry-After", str(retry_after))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        do_GET = respond
        do_HEAD = respond
        do_POST = respond
        do_PUT = respond
        do_PATCH = respond
        do_DELETE = respond
        do_OPTIONS = respond

        def log_message(self, _format, *_args):
            # Keep request paths, query parameters and credentials out of logs.
            pass

    return MaintenanceHandler


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bind", default="0.0.0.0", help="IPv4 bind address (default: all interfaces)")
    parser.add_argument("--port", type=positive_integer, default=3000, help="Use the application's HTTP port (default: 3000)")
    parser.add_argument("--message", default="", help="Additional plain-text message displayed on the maintenance page")
    parser.add_argument("--ends-at", type=end_time, help="Optional estimated return time in ISO format, including timezone offset")
    parser.add_argument("--retry-after", type=positive_integer, default=300, help="Retry-After header in seconds (default: 300)")
    parser.add_argument("--execute", action="store_true", help="Start listening; otherwise only print the plan")
    args = parser.parse_args()
    if args.port > 65535:
        parser.error("--port must be between 1 and 65535.")
    page = page_content(args.ends_at, args.message)
    print("Static maintenance page: " + str(Path(__file__).with_name("maintenance.html")), flush=True)
    print("HTTP listener: " + args.bind + ":" + str(args.port), flush=True)
    print("Website paths return HTML 503; /api paths return JSON 503. Retry-After: " + str(args.retry_after) + " seconds.", flush=True)
    if args.message:
        print("Additional message: " + args.message, flush=True)
    if args.ends_at:
        print("Estimated return (UTC): " + args.ends_at.isoformat(), flush=True)
    if not args.execute:
        print("PLAN ONLY: no listener started. Stop the app, then add --execute to serve the page.")
        return 0
    handler = maintenance_handler(page, args.retry_after, args.ends_at)
    with ThreadingHTTPServer((args.bind, args.port), handler) as server:
        print("Maintenance page is online. Keep this process running; press Ctrl+C to stop.", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            print("\nMaintenance server stopped.", flush=True)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except OSError as error:
        print("Cannot serve the maintenance page: " + str(error), file=sys.stderr)
        sys.exit(1)
