# ClingNote
Notepads for the desktop, dangling behaviour

ClingNote runs in the browser. Open `index.html`; there is nothing to install or build.

- **Hang a note:** double-click the wall, or press **New note**.
- **Select:** click a note, or reach it with Tab.
- **Write:** double-click a note, or select it and start typing or press Enter. Press Escape when you are done; the note stays selected.
- **Move:** drag a note and it swings from its pin. You can also move the selected note with the arrow keys (Alt + arrow keys while writing).
- **Cling:** drop a note's pin on the bottom edge of another note and it hangs from it. Drag it away to let go.
- **Color and delete:** use the buttons at the top of the note. A deleted note can be undone for 8 seconds.

Notes are saved in the browser's local storage, and open tabs follow each other. Without sync, clearing site data deletes them.

## Sync between computers

Sync is optional and runs in your own AWS account: Cognito for signing in, API Gateway and Lambda for the API, DynamoDB for the notes. The app keeps working offline and evens things out later. If the same note was written on two computers at once, both texts are kept, as two notes.

1. In the AWS console, open CloudFormation, choose a region, and create a stack from `aws/template.yaml`. Fill in the email address that may sign in. AWS sends a temporary password there.
2. Copy the stack's outputs into `AWS` near the top of the script in `index.html`. They are public addresses, not secrets.
3. Publish, open the app and press **Sign in to sync**.

Only the address in the stack can sign in. Signing out leaves the notes in that browser. Deleting the stack leaves the notes table and the user pool in place.

The tests in `tests/` say at the top how to run them.
