const nodemailer = require("nodemailer");

const sendEmail = async ({ to, subject, html }) => {
  
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT),
    secure: true,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });

  try {
    await transporter.verify();
    console.log("SMTP connected");
  } catch (err) {
    console.error(err);
  }

  await transporter.sendMail({
    from: `"${process.env.APP_NAME || "App"}" <${process.env.SMTP_FROM || process.env.SMTP_USER}>`,
    to,
    subject,
    html,
  });
};

module.exports = sendEmail;
