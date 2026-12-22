import mongoose from 'mongoose';

const jobSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: [true, 'Job title is required'],
      trim: true,
    },
    department: {
      type: String,
      required: [true, 'Department is required'],
      trim: true,
      default: 'Engineering',
    },
    employmentType: {
      type: String,
      enum: ['Full-Time', 'Part-Time', 'Contract', 'Internship'],
      default: 'Full-Time',
    },
    location: {
      type: String,
      required: [true, 'Location is required'],
      default: 'Remote',
    },
    salary: {
      type: String,
      trim: true,
      default: 'Competitive / Based on experience',
    },
    description: {
      type: String,
      required: [true, 'Job description is required'],
    },
    requirements: {
      type: [String],
      default: [],
    },
    responsibilities: {
      type: [String],
      default: [],
    },
    deadline: {
      type: Date,
      default: null,
    },
    status: {
      type: String,
      enum: ['Published', 'Closed', 'Draft'],
      default: 'Published',
    },
  },
  {
    timestamps: true,
  }
);

// A deadline is a calendar date (stored as UTC midnight). Applications are accepted until the
// end of that day in India (IST = UTC+5:30); after that the vacancy is no longer shown publicly.
export const isPastDeadline = (job, now = Date.now()) =>
  Boolean(job?.deadline) && now > new Date(job.deadline).getTime() + (24 - 5.5) * 60 * 60 * 1000;

const Job = mongoose.model('Job', jobSchema);
export default Job;
