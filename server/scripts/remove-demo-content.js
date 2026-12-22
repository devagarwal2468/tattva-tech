#!/usr/bin/env node
// Removes the sample records that the OLD backend auto-inserted into an empty database:
// 4 job openings with salaries, 4 case studies with invented clients/metrics, 3 articles
// credited to invented staff. A record is removed only if it matches the old sample exactly
// (title AND salary / client / author), so content you created yourself is never touched.
// Products are left alone (the public Products section shows the same list either way).
//
// Dry run (default, changes nothing):  npm run remove-demo-content
// Apply:                                npm run remove-demo-content -- --apply
import './load-env.js';
import mongoose from 'mongoose';
import Project from '../models/Project.js';
import Insight from '../models/Insight.js';
import Job from '../models/Job.js';
import { connectDB } from '../config/db.js';

const APPLY = process.argv.includes('--apply');

const demo = [
  [Job, { title: 'Senior Full-Stack Engineer (MERN / Next.js)', salary: '₹22L - ₹35L / yr' }],
  [Job, { title: 'AI / Machine Learning Engineer', salary: '₹25L - ₹40L / yr' }],
  [Job, { title: 'Senior Product Designer (UI/UX)', salary: '₹18L - ₹28L / yr' }],
  [Job, { title: 'Cloud DevOps & Site Reliability Engineer', salary: '₹20L - ₹32L / yr' }],
  [Project, { title: 'AI-Powered CRM Platform', clientName: 'Apex Enterprise Group' }],
  [Project, { title: 'E-commerce Mobile App', clientName: 'Vogue & Style Marketplace' }],
  [Project, { title: 'Analytics Dashboard', clientName: 'CloudScale Telemetry' }],
  [Project, { title: 'Autonomous Support Copilot', clientName: 'FinServe Global' }],
  [Insight, { title: 'How AI Agents Are Transforming Businesses in 2025', author: 'Aarav Mehta, Head of AI' }],
  [Insight, { title: 'Key Features Every Modern SaaS Product Should Have', author: 'Priya Sharma, Product Architect' }],
  [Insight, { title: 'The Future of Web Development in the Age of AI', author: 'Karan Patel, Principal Engineer' }],
];

try {
  await connectDB();
  console.log(APPLY ? 'APPLYING changes' : 'DRY RUN - nothing will be changed (add --apply to delete)');
  let found = 0;
  for (const [Model, filter] of demo) {
    const n = await Model.countDocuments(filter);
    if (!n) continue;
    found += n;
    console.log(`  ${Model.modelName}: ${filter.title} (${n})`);
    if (APPLY) await Model.deleteMany(filter);
  }
  console.log(found ? `${found} sample record(s) ${APPLY ? 'deleted' : 'found'}.` : 'No sample records found.');
} catch (error) {
  console.error(`Failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
