#!/usr/bin/env node
// Delete an admin account, e.g. the old default admin@tattvaatech.com / admin123 one,
// or any account someone created through the old public /api/auth/register endpoint.
//   npm run delete-admin -- --email someone@example.com
import './load-env.js';
import mongoose from 'mongoose';
import User from '../models/User.js';
import { connectDB } from '../config/db.js';

const i = process.argv.indexOf('--email');
const email = i !== -1 ? process.argv[i + 1]?.trim().toLowerCase() : undefined;
if (!email) {
  console.error('Usage: npm run delete-admin -- --email someone@example.com');
  process.exit(1);
}
try {
  await connectDB();
  const total = await User.countDocuments();
  const user = await User.findOne({ email });
  if (!user) console.log(`No admin with email ${email}.`);
  else if (total <= 1) console.log('Refusing to delete the last admin account. Create another one first.');
  else {
    await User.deleteOne({ _id: user._id });
    console.log(`Deleted admin ${email}.`);
  }
} catch (error) {
  console.error(`Failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
