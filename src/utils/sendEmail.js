const { Resend } = require("resend");

const key = process.env.RESEND_EMAIL_KEY;

if (!key) {
  throw new Error("RESEND_EMAIL_KEY is not configured");
}

const resend = new Resend(key);

const sendEmail = async ({ to, subject, html }) => {
  try {
    const { data, error } = await resend.emails.send({
      from: "onboarding@resend.dev",
      to,
      subject,
      html,
    });

    if (error) {
      throw new Error(error.message);
    }

    return data;
  } catch (error) {
    console.error("Email sending failed:", error);
    throw error;
  }
};

module.exports = sendEmail;
