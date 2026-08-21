const Resend = require("resend");

const sendEmail = async ({ to, subject, html }) => {
  const key = process.env.RESEND_EMAIL_KEY
  const resend = new Resend(key);

  resend.emails.send({
    from: "onboarding@resend.dev",
    to,
    subject,
    html,
  });
};

module.exports = sendEmail;
