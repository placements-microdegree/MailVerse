import dotenv from "dotenv";
import mongoose from "mongoose";
import AppUser from "../models/AppUser.js";

dotenv.config();

const mongoUri =
  process.env.MONGO_URI || "mongodb://localhost:27017/EmailAggrigator";

async function run() {
  await mongoose.connect(mongoUri, { autoIndex: false });
  console.log("Connected to MongoDB");

  const users = await AppUser.find({}).lean();
  const missing = [];
  for (const u of users) {
    const accounts = u.connectedAccounts || [];
    for (const a of accounts) {
      if (!a.refreshToken) {
        missing.push({
          appUserId: u._id,
          email: u.email,
          accountEmail: a.email || null,
          googleId: a.googleId || null,
        });
      }
    }
  }

  if (missing.length === 0) {
    console.log("No connected accounts are missing a refresh token.");
  } else {
    console.log(`Found ${missing.length} account(s) missing refresh tokens:`);
    missing.forEach((m) => console.log(JSON.stringify(m)));
  }

  await mongoose.disconnect();
}

run().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});
