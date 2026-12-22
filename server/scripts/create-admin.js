#!/usr/bin/env node
// Create an admin account, or reset the password of an existing one.
// This replaces the old public /api/auth/register endpoint (anyone could make themselves admin).
//
//   ADMIN_PASSWORD='long-secret-pass' npm run create-admin -- --email you@tattvatechsolutions.in --name "Your Name"
//
// (Passing the password through ADMIN_PASSWORD keeps it out of the process list;
//  --password "..." also works.)  Uses MONGODB_URI from server/.env or the environment.
import './load-env.js';
import mongoose from 'mongoose';
import User from '../models/User.js';
import { connectDB } from '../config/db.js';
import { isValidEmail } from '../utils/security.js';

const args = process.argv.slice(2);
const getArg = (flag) => {
  const i = args.indexOf(flag);
  return i !== -1 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
};

const email = getArg('--email')?.trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD || getArg('--password');
const name = getArg('--name') || 'Tattva Tech Admin';

if (!email || !password) {
  console.error('Usage: ADMIN_PASSWORD="long-secret" npm run create-admin -- --email you@company.com [--name "Name"]');
  process.exit(1);
}
if (!isValidEmail(email)) {
  console.error('Invalid email address.');
  process.exit(1);
}
if (password.length < 10) {
  console.error('Password must be at least 10 characters.');
  process.exit(1);
}

try {
  await connectDB();
  let user = await User.findOne({ email });
  if (user) {
    user.password = password;
    user.tokenVersion = (user.tokenVersion || 0) + 1; // log out old sessions
    if (getArg('--name')) user.name = name;
    await user.save();
    console.log(`Password reset for existing admin: ${email}`);
  } else {
    await User.create({ name, email, password, role: 'admin' });
    console.log(`Created admin: ${email}`);
  }
  const others = await User.find({ email: mongoose.trusted({ $ne: email }) }).select('email createdAt').lean();
  if (others.length) {
    console.log('\nOther admin accounts in this database (remove any you do not recognise with --delete <email>):');
    others.forEach((u) => console.log(`  - ${u.email} (created ${u.createdAt?.toISOString?.() || '?'})`));
  }
} catch (error) {
  console.error(`Failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
