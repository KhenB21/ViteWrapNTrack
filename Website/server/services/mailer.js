// Sends email through Resend (Render's free plan blocks SMTP ports).
// Without RESEND_API_KEY (local testing) the email is skipped and the code is printed
// in the server window so you can still finish the flow.
const { Resend } = require('resend');

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

async function sendEmail({ to, subject, html, text }) {
  if (!resend) {
    console.log(`[email skipped: no RESEND_API_KEY] to=${to} subject="${subject}"${text ? `\n${text}` : ''}`);
    return { skipped: true };
  }
  const { error } = await resend.emails.send({
    from: process.env.EMAIL_FROM || 'onboarding@resend.dev', to, subject, html, text,
  });
  if (error) throw new Error(error.message || 'Resend send failed');
  return { sent: true };
}

module.exports = { sendEmail };
