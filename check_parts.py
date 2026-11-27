#!/usr/bin/env python3
"""Check for new part requests in Google Sheet.

Now uses timestamp-based tracking instead of row counting to handle gaps in the sheet.
"""

import os
import json
import sys
from pathlib import Path
from google.oauth2 import service_account
from googleapiclient.discovery import build
from datetime import datetime

SCOPES = ['https://www.googleapis.com/auth/spreadsheets.readonly']
SERVICE_ACCOUNT_FILE = os.environ.get('GOOGLE_APPLICATION_CREDENTIALS', '')
SPREADSHEET_ID = os.environ.get('GOOGLE_PARTS_SPREADSHEET_ID', '')
SHEET_NAME = os.environ.get('GOOGLE_PARTS_SHEET_NAME', 'Parts Request')
STATE_FILE = Path(__file__).parent / 'state.json'

def get_sheet_data():
    """Fetch all rows from Parts Request sheet."""
    if not SERVICE_ACCOUNT_FILE or not SPREADSHEET_ID:
        raise ValueError('Set GOOGLE_APPLICATION_CREDENTIALS and GOOGLE_PARTS_SPREADSHEET_ID first.')
    creds = service_account.Credentials.from_service_account_file(
        SERVICE_ACCOUNT_FILE, scopes=SCOPES)
    service = build('sheets', 'v4', credentials=creds)

    result = service.spreadsheets().values().get(
        spreadsheetId=SPREADSHEET_ID,
        range=f"'{SHEET_NAME}'!A:Z"
    ).execute()

    return result.get('values', [])

def main():
    # Load state
    state = json.loads(STATE_FILE.read_text()) if STATE_FILE.exists() else {}

    # Get processed timestamps (local record)
    processed = set(state.get('monitors', {}).get('part_requests', {}).get('processed_timestamps', []))

    # Get current data
    rows = get_sheet_data()

    if not rows or len(rows) < 1:
        print(json.dumps({'new_requests': [], 'count': 0}))
        sys.exit(0)

    headers = rows[0]
    data_rows = rows[1:] if len(rows) > 1 else []

    new_requests = []

    for row in data_rows:
        # Skip empty rows
        if not any(row):
            continue

        # Build request dict
        request = {}
        for i, header in enumerate(headers):
            request[header] = row[i] if i < len(row) else ''

        # Use timestamp as unique ID
        timestamp = request.get('Timestamp', '').strip()

        if not timestamp:
            # Skip rows without timestamp
            continue

        # Check if already processed
        if timestamp in processed:
            continue

        # New request found
        new_requests.append(request)
        processed.add(timestamp)

    # Update state with processed timestamps
    if 'monitors' not in state:
        state['monitors'] = {}
    if 'part_requests' not in state['monitors']:
        state['monitors']['part_requests'] = {}

    state['monitors']['part_requests']['processed_timestamps'] = sorted(list(processed))
    state['monitors']['part_requests']['sheet_id'] = SPREADSHEET_ID
    state['monitors']['part_requests']['last_check'] = datetime.now().isoformat()

    STATE_FILE.write_text(json.dumps(state, indent=2))

    # Output results
    if new_requests:
        print(json.dumps({
            'new_requests': new_requests,
            'count': len(new_requests)
        }, indent=2))
        sys.exit(1)  # Signal new items found
    else:
        print(json.dumps({'new_requests': [], 'count': 0}))
        sys.exit(0)  # No new items

if __name__ == '__main__':
    main()
