import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  ArrowRight,
  Globe,
  Clock,
  TrendingUp,
  Heart,
  Briefcase,
  MapPin,
  CheckCircle,
  Send,
  Upload,
  Loader2,
  RefreshCw,
  ChevronDown,
  CalendarClock,
  AlertCircle,
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { fetchPublicJobs, submitJobApplication } from '../services/api';
import Modal from '../components/Modal';
import useSlowHint, { WAKING_MESSAGE } from '../hooks/useSlowHint';

const MAX_RESUME_BYTES = 4 * 1024 * 1024; // same limit as the API
const RESUME_EXTENSIONS = /\.(pdf|docx?)$/i;
// Same rules as the API (server/utils/security.js) so visitors see the problem before uploading.
const EMAIL_RULE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[A-Za-z]{2,24}$/;
const isValidPhone = (value) => /^[+()\-.\s\d]{7,20}$/.test(value) && (value.match(/\d/g) || []).length >= 7;
const isHttpUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

// A deadline is a calendar date: applications are accepted until the end of that day
// in India (IST), exactly like the API decides it.
const deadlinePassed = (job) =>
  Boolean(job.deadline) && Date.now() > new Date(job.deadline).getTime() + 24 * 60 * 60 * 1000 - 5.5 * 60 * 60 * 1000;
const formatDeadline = (deadline) => {
  const date = new Date(deadline);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
};

const EMPTY_FORM = { applicantName: '', email: '', phone: '', portfolioUrl: '', coverLetter: '' };
const FIELD_CLASS =
  'w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-base sm:text-xs focus:outline-none focus:ring-2 focus:ring-blue-500 aria-[invalid=true]:border-rose-400';

export default function Careers({ setActivePage }) {
  const [jobs, setJobs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [expandedJobId, setExpandedJobId] = useState(null);
  const [selectedJob, setSelectedJob] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const slowLoad = useSlowHint(loading);
  const slowSubmit = useSlowHint(submitting);
  const [applicationSubmitted, setApplicationSubmitted] = useState(false);
  const [error, setError] = useState(null);
  const [invalidField, setInvalidField] = useState(null);

  // Form inputs
  const [formData, setFormData] = useState(EMPTY_FORM);
  const [resumeFile, setResumeFile] = useState(null);
  const submittingRef = useRef(false);
  const loadIdRef = useRef(0);
  const errorRef = useRef(null);

  const perks = [
    { title: 'Remote Friendly', icon: Globe, desc: 'Work from anywhere with high autonomy.' },
    { title: 'Flexible Work', icon: Clock, desc: 'Flexible asynchronous hours & balance.' },
    { title: 'Learning & Growth', icon: TrendingUp, desc: '$2,000/yr conference & book budget.' },
    { title: 'Great Team Culture', icon: Heart, desc: 'Ego-free, collaborative craftspeople.' },
  ];

  const loadJobs = useCallback(async ({ silent = false } = {}) => {
    const loadId = ++loadIdRef.current;
    try {
      if (!silent) setLoading(true);
      const data = await fetchPublicJobs();
      if (loadId !== loadIdRef.current) return;
      setJobs(Array.isArray(data) ? data : []);
      setLoadError(false);
    } catch (err) {
      if (loadId !== loadIdRef.current) return;
      console.warn('Could not load vacancies:', err);
      if (!silent) {
        setJobs([]);
        setLoadError(true);
      }
    } finally {
      if (loadId === loadIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadJobs();
    return () => {
      loadIdRef.current += 1; // ignore an answer that arrives after leaving the page
    };
  }, [loadJobs]);

  const openJobs = jobs.filter((job) => !deadlinePassed(job));

  const handleOpenApply = (job) => {
    setSelectedJob(job);
    setError(null);
    setInvalidField(null);
    setApplicationSubmitted(false);
    setFormData(EMPTY_FORM);
    setResumeFile(null);
  };

  const closeApply = () => {
    if (submittingRef.current) return; // do not lose an upload that is in progress
    setSelectedJob(null);
  };

  const showError = (message, field = null) => {
    setError(message);
    setInvalidField(field);
    // Bring the message into view inside the (scrollable) dialog.
    window.requestAnimationFrame(() => errorRef.current?.scrollIntoView({ block: 'nearest' }));
  };

  const setField = (field) => (event) => {
    const value = event.target.value;
    setFormData((prev) => ({ ...prev, [field]: value }));
    if (invalidField === field) {
      setInvalidField(null);
      setError(null);
    }
  };

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!RESUME_EXTENSIONS.test(file.name)) {
      setResumeFile(null);
      e.target.value = '';
      showError('Only PDF, DOC or DOCX files are accepted for the resume.', 'resume');
      return;
    }
    if (file.size > MAX_RESUME_BYTES) {
      setResumeFile(null);
      e.target.value = '';
      showError('Resume file is too large. Please upload a PDF, DOC or DOCX under 4 MB.', 'resume');
      return;
    }
    if (file.size === 0) {
      setResumeFile(null);
      e.target.value = '';
      showError('This file is empty. Please choose your resume again.', 'resume');
      return;
    }
    setResumeFile(file);
    if (invalidField === 'resume') {
      setError(null);
      setInvalidField(null);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submittingRef.current) return;
    setError(null);
    setInvalidField(null);

    const applicantName = formData.applicantName.trim();
    const email = formData.email.trim();
    const phone = formData.phone.trim();
    const portfolioUrl = formData.portfolioUrl.trim();

    if (!applicantName) return showError('Please enter your full name.', 'applicantName');
    if (!EMAIL_RULE.test(email)) return showError('Please enter a valid email address, for example name@example.com.', 'email');
    if (!isValidPhone(phone)) return showError('Please enter a valid phone number (digits only, with country code if you like).', 'phone');
    if (portfolioUrl && !isHttpUrl(portfolioUrl)) {
      return showError('The LinkedIn / portfolio link must start with http:// or https://', 'portfolioUrl');
    }
    if (!resumeFile) return showError('Please upload your resume (PDF, DOC or DOCX, max 4 MB).', 'resume');

    try {
      submittingRef.current = true;
      setSubmitting(true);
      const payload = new FormData();
      payload.append('jobId', selectedJob._id);
      payload.append('jobTitle', selectedJob.title);
      payload.append('applicantName', applicantName);
      payload.append('email', email);
      payload.append('phone', phone);
      payload.append('portfolioUrl', portfolioUrl);
      payload.append('coverLetter', formData.coverLetter.trim());
      payload.append('resume', resumeFile);

      await submitJobApplication(payload);

      setFormData((prev) => ({ ...prev, email }));
      setApplicationSubmitted(true);
      if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        confetti({
          particleCount: 70,
          spread: 60,
          origin: { y: 0.6 },
          colors: ['#2563eb', '#10b981', '#38bdf8'],
        });
      }
    } catch (err) {
      showError(err.message || 'Failed to submit application. Please check all fields.');
      // The role may have been closed meanwhile: refresh the list behind the form.
      if (/no longer accepting/i.test(err.message || '')) loadJobs({ silent: true });
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="pt-28 pb-20">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        
        {/* ================= HERO SECTION (Screen 9) ================= */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-center pb-16 border-b border-slate-200/80">
          
          {/* Left Text */}
          <div className="lg:col-span-7 space-y-4 text-left">
            <span className="text-xs font-bold tracking-widest text-blue-600 uppercase">
              Careers at Tattva Tech
            </span>
            <h1 className="text-3xl sm:text-4xl lg:text-5xl font-extrabold text-slate-900 tracking-tight leading-tight">
              Build the Future With Us
            </h1>
            <p className="text-base sm:text-lg text-slate-600 leading-relaxed max-w-xl">
              Join a team of passionate thinkers, builders and creators working on impactful technology products.
            </p>

            {/* 4 Perks Badges (Matching Screen 9) */}
            <div className="pt-4 grid grid-cols-2 sm:grid-cols-4 gap-3">
              {perks.map((perk, i) => (
                <div
                  key={i}
                  className="p-3 bg-white rounded-xl border border-slate-200/90 shadow-2xs flex flex-col items-center text-center gap-1.5"
                >
                  <div className="w-8 h-8 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center">
                    <perk.icon className="w-4 h-4" />
                  </div>
                  <span className="text-xs font-bold text-slate-800">{perk.title}</span>
                </div>
              ))}
            </div>

            {/* Action */}
            <div className="pt-4">
              <button
                onClick={() => {
                  const el = document.getElementById('open-positions');
                  el?.scrollIntoView({ behavior: 'smooth' });
                }}
                className="px-6 py-3 rounded-full bg-blue-600 hover:bg-blue-700 text-white font-semibold text-sm shadow-md shadow-blue-500/25 transition-all inline-flex items-center gap-2"
              >
                <span>View Open Positions</span>
                <ArrowRight className="w-4 h-4" />
              </button>
            </div>
          </div>

          {/* Right Visual: Collaborative Workspace Card with Badge (Matching Screen 9) */}
          <div className="lg:col-span-5 relative">
            <div className="relative rounded-3xl overflow-hidden shadow-2xl border border-slate-200 bg-slate-900 min-h-[340px] flex items-center justify-center p-6 text-center">
              
              <div className="absolute inset-0 bg-gradient-to-tr from-slate-950 via-slate-900 to-blue-900 opacity-90"></div>
              <div className="absolute inset-0 opacity-10 bg-[radial-gradient(#38bdf8_1px,transparent_1px)] [background-size:20px_20px]"></div>

              <div className="relative z-10 space-y-4">
                <div className="flex items-center justify-center gap-2 text-white">
                  <div className="w-8 h-8 rounded-lg bg-blue-600 flex items-center justify-center text-white">
                    <span className="font-black text-sm">T</span>
                  </div>
                  <div className="text-left">
                    <div className="text-base font-black tracking-wide">TATTVA TECH</div>
                    <div className="text-[8px] tracking-[0.2em] text-blue-400 font-bold">IDEAS INTO IMPACT</div>
                  </div>
                </div>

                <p className="text-xs text-slate-300 max-w-xs leading-relaxed">
                  Collaborative spaces designed for deep engineering focus, rapid whiteboarding, and team momentum.
                </p>

                <div className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-white/95 backdrop-blur-md border border-blue-200 shadow-xl text-slate-900 text-xs font-bold animate-float-medium select-none">
                  <span className="text-blue-600">✦ Grow</span>
                  <span className="text-slate-300">•</span>
                  <span className="text-cyan-600">Learn</span>
                  <span className="text-slate-300">•</span>
                  <span className="text-indigo-600">Innovate</span>
                </div>
              </div>
            </div>
          </div>

        </div>

        {/* ================= OPEN POSITIONS SECTION ================= */}
        <div id="open-positions" className="mt-16 scroll-mt-28">
          <div className="text-left mb-8 flex flex-wrap items-end justify-between gap-3">
            <div>
              <span className="text-xs font-bold tracking-widest text-blue-600 uppercase">
                Join The Mission
              </span>
              <h2 className="text-2xl sm:text-3xl font-extrabold text-slate-900 mt-1">
                Current Openings{!loading && !loadError ? ` (${openJobs.length})` : ''}
              </h2>
            </div>
            <button
              type="button"
              onClick={() => loadJobs()}
              disabled={loading}
              className="text-xs text-blue-600 hover:underline flex items-center gap-1 font-semibold disabled:opacity-60"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span>Refresh Roles</span>
            </button>
          </div>

          {loading ? (
            <div className="py-20 text-center text-xs text-slate-500 flex flex-col items-center gap-2" role="status">
              <RefreshCw className="w-7 h-7 animate-spin text-blue-600" aria-hidden="true" />
              <span>Loading open positions...</span>
              {slowLoad && <span className="max-w-xs">{WAKING_MESSAGE}</span>}
            </div>
          ) : loadError ? (
            <div className="bg-white rounded-3xl p-12 border border-slate-200 text-center text-slate-500 space-y-3" role="alert">
              <AlertCircle className="w-10 h-10 mx-auto text-slate-300" aria-hidden="true" />
              <h3 className="text-base font-bold text-slate-700">We could not load open positions right now</h3>
              <p className="text-xs">Please check your connection and try again in a minute.</p>
              <button
                type="button"
                onClick={() => loadJobs()}
                className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-full bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-sm"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Try again</span>
              </button>
            </div>
          ) : jobs.length === 0 ? (
            <div className="bg-white rounded-3xl p-12 border border-slate-200 text-center text-slate-500 space-y-2">
              <Briefcase className="w-10 h-10 mx-auto text-slate-300" aria-hidden="true" />
              <h3 className="text-base font-bold text-slate-700">No active vacancies right now</h3>
              <p className="text-xs">Feel free to introduce yourself through our contact form for future openings.</p>
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => setActivePage('contact')}
                  className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-full bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shadow-sm"
                >
                  <span>Contact Us</span>
                  <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              {jobs.map((job) => {
                const closed = deadlinePassed(job);
                const expanded = expandedJobId === job._id;
                const detailsId = `job-details-${job._id}`;
                const responsibilities = (job.responsibilities || []).filter(Boolean);
                const requirements = (job.requirements || []).filter(Boolean);
                return (
                  <article
                    key={job._id}
                    className="job-card bg-white rounded-2xl p-6 border border-slate-200/90 shadow-sm hover:shadow-md transition-all duration-200 text-left"
                  >
                    <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
                      <div className="space-y-2 max-w-2xl min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-bold text-blue-600 bg-blue-50 px-2.5 py-0.5 rounded-full">
                            {job.department}
                          </span>
                          <span className="text-xs font-medium text-slate-500 bg-slate-100 px-2.5 py-0.5 rounded-full">
                            {job.employmentType}
                          </span>
                          {job.salary && (
                            <span className="text-xs font-semibold text-emerald-700 bg-emerald-50 px-2.5 py-0.5 rounded-full">
                              {job.salary}
                            </span>
                          )}
                        </div>

                        <h3 className="text-lg font-bold text-slate-900 break-words">{job.title}</h3>

                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
                          <span className="flex items-center gap-1">
                            <MapPin className="w-3.5 h-3.5" aria-hidden="true" />
                            {job.location}
                          </span>
                          {job.deadline && formatDeadline(job.deadline) && (
                            <span className={`flex items-center gap-1 ${closed ? 'text-rose-600 font-semibold' : ''}`}>
                              <CalendarClock className="w-3.5 h-3.5" aria-hidden="true" />
                              {closed ? `Applications closed on ${formatDeadline(job.deadline)}` : `Apply by ${formatDeadline(job.deadline)}`}
                            </span>
                          )}
                          {!closed && <span>Apply directly with resume</span>}
                        </div>

                        {!expanded && (
                          <p className="text-xs text-slate-600 leading-relaxed line-clamp-2 break-words">
                            {job.description}
                          </p>
                        )}

                        <button
                          type="button"
                          aria-expanded={expanded}
                          aria-controls={detailsId}
                          onClick={() => setExpandedJobId(expanded ? null : job._id)}
                          className="inline-flex items-center gap-1 text-xs font-bold text-blue-600 hover:text-blue-700"
                        >
                          <span>{expanded ? 'Hide details' : 'View details'}</span>
                          <ChevronDown className={`w-3.5 h-3.5 ${expanded ? 'rotate-180' : ''}`} aria-hidden="true" />
                        </button>
                      </div>

                      {closed ? (
                        <span className="px-4 py-2 rounded-full bg-slate-100 text-slate-600 text-xs font-bold self-start md:self-center flex-shrink-0">
                          Applications closed
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleOpenApply(job)}
                          aria-label={`Apply now for ${job.title}`}
                          className="px-6 py-2.5 rounded-full bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-md shadow-blue-500/25 transition-all self-start md:self-center flex items-center gap-1.5 flex-shrink-0"
                        >
                          <span>Apply Now</span>
                          <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>

                    {expanded && (
                      <div id={detailsId} className="mt-5 pt-5 border-t border-slate-100 space-y-4 text-xs text-slate-600 leading-relaxed">
                        <div>
                          <h4 className="text-xs font-bold text-slate-900 uppercase tracking-wider mb-1.5">About the role</h4>
                          <p className="whitespace-pre-line break-words">{job.description}</p>
                        </div>
                        {responsibilities.length > 0 && (
                          <div>
                            <h4 className="text-xs font-bold text-slate-900 uppercase tracking-wider mb-1.5">Responsibilities</h4>
                            <ul className="list-disc pl-5 space-y-1">
                              {responsibilities.map((item, index) => (
                                <li key={index} className="break-words">{item}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {requirements.length > 0 && (
                          <div>
                            <h4 className="text-xs font-bold text-slate-900 uppercase tracking-wider mb-1.5">Requirements</h4>
                            <ul className="list-disc pl-5 space-y-1">
                              {requirements.map((item, index) => (
                                <li key={index} className="break-words">{item}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </div>

      </div>

      {/* ================= APPLY NOW MODAL ================= */}
      {selectedJob && (
        <Modal onClose={closeApply} label={`Apply for ${selectedJob.title}`} maxWidth="max-w-lg">
          {applicationSubmitted ? (
            <div className="text-center py-8 space-y-4" role="status">
              <div className="w-16 h-16 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto shadow-inner">
                <CheckCircle className="w-10 h-10" aria-hidden="true" />
              </div>
              <h3 className="text-2xl font-black text-slate-900">Application Submitted!</h3>
              <p className="text-xs text-slate-600 leading-relaxed max-w-sm mx-auto break-words">
                Thank you for applying for the <b>{selectedJob.title}</b> position. We have received your application and resume. Our team will review it and contact you at <b>{formData.email}</b>.
              </p>
              <div className="pt-4">
                <button
                  type="button"
                  onClick={() => setSelectedJob(null)}
                  className="px-6 py-2.5 rounded-full bg-slate-900 text-white text-xs font-bold shadow"
                >
                  Close Window
                </button>
              </div>
            </div>
          ) : (
            <div>
              <span className="text-[10px] font-bold text-blue-600 uppercase tracking-widest">
                Candidate Application Form
              </span>
              <h3 className="text-xl font-black text-slate-900 mt-1 mb-1 pr-10 break-words">{selectedJob.title}</h3>
              <p className="text-xs text-slate-500 mb-5">{selectedJob.department} • {selectedJob.location}</p>

              <form onSubmit={handleSubmit} noValidate className="space-y-3.5 text-xs">
                <div>
                  <label htmlFor="apply-name" className="block font-semibold text-slate-700 mb-1">Full Name *</label>
                  <input
                    id="apply-name"
                    name="applicantName"
                    type="text"
                    required
                    maxLength={100}
                    autoComplete="name"
                    placeholder="Jane Doe"
                    aria-invalid={invalidField === 'applicantName'}
                    value={formData.applicantName}
                    onChange={setField('applicantName')}
                    className={FIELD_CLASS}
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="apply-email" className="block font-semibold text-slate-700 mb-1">Email Address *</label>
                    <input
                      id="apply-email"
                      name="email"
                      type="email"
                      required
                      maxLength={254}
                      autoComplete="email"
                      placeholder="jane@example.com"
                      aria-invalid={invalidField === 'email'}
                      value={formData.email}
                      onChange={setField('email')}
                      className={FIELD_CLASS}
                    />
                  </div>
                  <div>
                    <label htmlFor="apply-phone" className="block font-semibold text-slate-700 mb-1">Phone Number *</label>
                    <input
                      id="apply-phone"
                      name="phone"
                      type="tel"
                      required
                      maxLength={20}
                      autoComplete="tel"
                      placeholder="+91 98765 43210"
                      aria-invalid={invalidField === 'phone'}
                      value={formData.phone}
                      onChange={setField('phone')}
                      className={FIELD_CLASS}
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor="apply-portfolio" className="block font-semibold text-slate-700 mb-1">LinkedIn / Portfolio URL</label>
                  <input
                    id="apply-portfolio"
                    name="portfolioUrl"
                    type="url"
                    maxLength={2048}
                    autoComplete="url"
                    placeholder="https://linkedin.com/in/janedoe"
                    aria-invalid={invalidField === 'portfolioUrl'}
                    value={formData.portfolioUrl}
                    onChange={setField('portfolioUrl')}
                    className={FIELD_CLASS}
                  />
                </div>

                {/* Resume Upload File */}
                <div>
                  <span id="apply-resume-label" className="block font-semibold text-slate-700 mb-1">Resume / CV (PDF, DOC, DOCX, max 4 MB) *</span>
                  <label
                    className={`resume-picker cursor-pointer flex items-center gap-2 px-4 py-2.5 rounded-xl border-2 border-dashed bg-blue-50/50 hover:bg-blue-50 transition-colors text-blue-700 w-full justify-center focus-within:ring-2 focus-within:ring-blue-500 ${
                      invalidField === 'resume' ? 'border-rose-400' : 'border-blue-200'
                    }`}
                  >
                    <Upload className="w-4 h-4 text-blue-600 flex-shrink-0" aria-hidden="true" />
                    <span className="font-semibold min-w-0 break-all">
                      {resumeFile ? resumeFile.name : 'Choose Resume Document'}
                    </span>
                    {/* Visually hidden but still focusable (a display:none required file input blocks the form silently). */}
                    <input
                      name="resume"
                      type="file"
                      accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                      aria-labelledby="apply-resume-label"
                      aria-invalid={invalidField === 'resume'}
                      onChange={handleFileChange}
                      className="sr-only"
                    />
                  </label>
                </div>

                <div>
                  <label htmlFor="apply-cover" className="block font-semibold text-slate-700 mb-1">Cover Letter / Note to Team</label>
                  <textarea
                    id="apply-cover"
                    name="coverLetter"
                    rows="3"
                    placeholder="Tell us what excites you about this role and Tattvaa Tech..."
                    value={formData.coverLetter}
                    maxLength={3000}
                    onChange={setField('coverLetter')}
                    className={`${FIELD_CLASS} resize-none`}
                  ></textarea>
                </div>

                {error && (
                  <div ref={errorRef} role="alert" className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5" aria-hidden="true" />
                    <span>{error}</span>
                  </div>
                )}

                <div className="pt-2">
                  <button
                    type="submit"
                    disabled={submitting}
                    className="w-full py-3.5 rounded-full bg-blue-600 hover:bg-blue-700 text-white font-bold shadow-md shadow-blue-500/25 transition-all flex items-center justify-center gap-2 disabled:opacity-60"
                  >
                    {submitting ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                        <span>Uploading Resume & Submitting...</span>
                      </>
                    ) : (
                      <>
                        <Send className="w-4 h-4" aria-hidden="true" />
                        <span>Submit Application</span>
                      </>
                    )}
                  </button>
                  {slowSubmit && (
                    <p className="mt-2 text-center text-xs text-slate-500" role="status">{WAKING_MESSAGE}</p>
                  )}
                </div>
              </form>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}
