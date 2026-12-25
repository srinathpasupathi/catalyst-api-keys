# The prompt

Open this folder in your coding agent and paste this:

```text
Set up this repo in my Catalyst project. Read README.md and AGENTS.md first.

1. Check that I have Node 22 or later and the Catalyst CLI, and that I'm logged in. If not, tell me what to run and wait.
2. Run `npm run setup` and `npm test`. Stop if a test fails.
3. Show me my Catalyst projects and ask which one to use. Don't pick one for me.
4. Run `catalyst init` for that project. Keep the existing catalyst.json and functions folder.
5. Create the tables ApiKeys and RateWindows exactly as in the README, including IsUnique on key_id, rotated_from and window_key.
   If you have no tool for that, give me the steps for the console and wait until I'm done.
6. Tell me to run `npm run new-admin-key` in my own terminal and to keep the key.
   Copy catalyst-config.example.json to catalyst-config.json in the same folder and ask me for the hash only, never the key.
   Leave LIMITER on datastore.
7. Show me what will be deployed and ask before you run `catalyst deploy --only functions:api_keys_demo`.
8. Give me the curl commands to create a key with a limit of 5 per day, call /quotes six times and see the 429,
   then revoke the key and see the 401. I run the ones that need the admin key.
9. Then show me how to use the api-keys folder in my own function.
```
