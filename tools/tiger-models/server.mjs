import { createRelay, readToken } from "./relay.mjs";

createRelay({ accountId: process.env.CLOUDFLARE_ACCOUNT_ID, token: readToken(process.env.CREDENTIALS_DIRECTORY) }).listen(8319, "127.0.0.1", () => {
  console.log("The model relay listens on 127.0.0.1:8319.");
});
