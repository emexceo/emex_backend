const { Resend } = require("resend");

let client = null;
const getClient = () => {
  const key = process.env.RESEND_EMAIL_KEY;
  if (!key) throw new Error("RESEND_EMAIL_KEY is not configured");
  if (!client) client = new Resend(key);
  return client;
};

// EMAIL_FROM must be an address on a domain verified in Resend, e.g.
// "Emexstores <no-reply@yourdomain.com>". Resend's shared onboarding sender
// only delivers to the account owner, so real customers would never get mail.
const FROM = () => process.env.EMAIL_FROM || "Emexstores <onboarding@resend.dev>";

const sendEmail = async ({ to, subject, html }) => {
  try {
    const { data, error } = await getClient().emails.send({ from: FROM(), to, subject, html });
    if (error) throw new Error(error.message);
    return data;
  } catch (error) {
    console.error("Email sending failed:", error.message);
    throw error;
  }
};

module.exports = sendEmail;
