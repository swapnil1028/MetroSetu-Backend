const nodemailer = require("nodemailer");
const axios = require("axios");

function buildTransporter() {
  const user = process.env.SMTP_USER || process.env.EMAIL_USER;
  const pass = (process.env.SMTP_PASS || process.env.EMAIL_PASS || "").replace(/\s+/g, "");
  if (!user || !pass) return null;

  const host = process.env.SMTP_HOST || "smtp.gmail.com";
  const port = Number(process.env.SMTP_PORT || 587);

  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    requireTLS: port === 587,
    family: 4, // Force IPv4 to avoid IPv6 timeouts on cloud hosts like Render
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
    auth: { user, pass },
  });
}

async function sendViaBrevo({ toEmail, toName, fromEmail, subject, text, html }) {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey || !toEmail) return false;

  await axios.post(
    "https://api.brevo.com/v3/smtp/email",
    {
      sender: { name: "MetroSetu SOS", email: fromEmail },
      to: [{ email: toEmail, name: toName || toEmail }],
      subject,
      textContent: text,
      htmlContent: html,
    },
    {
      headers: {
        "api-key": apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      timeout: 8000,
    }
  );
  return true;
}

async function sendViaResend({ toEmail, fromEmail, subject, text, html }) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey || !toEmail) return false;

  await axios.post(
    "https://api.resend.com/emails",
    {
      from: process.env.RESEND_FROM || `MetroSetu SOS <${fromEmail || "onboarding@resend.dev"}>`,
      to: [toEmail],
      subject,
      text,
      html,
    },
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      timeout: 8000,
    }
  );
  return true;
}

async function sendEmail({ toEmail, toName, fromEmail, subject, text, html, transporter }) {
  // Prefer HTTPS email APIs first because cloud free tiers (like Render) often block outbound SMTP ports
  if (process.env.BREVO_API_KEY) {
    await sendViaBrevo({ toEmail, toName, fromEmail, subject, text, html });
    return "brevo_sent";
  }
  if (process.env.RESEND_API_KEY) {
    await sendViaResend({ toEmail, fromEmail, subject, text, html });
    return "resend_sent";
  }
  if (transporter) {
    await transporter.sendMail({
      from: `"MetroSetu SOS" <${fromEmail}>`,
      to: toEmail,
      subject,
      text,
      html,
    });
    return "smtp_sent";
  }
  return null;
}

async function sendTwilioSMS(toPhone, body) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_FROM;
  if (!sid || !token || !from || !toPhone) return false;

  const normalized = toPhone.startsWith("+") ? toPhone : `+91${toPhone.replace(/\D/g, "").slice(-10)}`;
  const auth = Buffer.from(`${sid}:${token}`).toString("base64");
  const params = new URLSearchParams({ To: normalized, From: from, Body: body });
  await axios.post(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, params.toString(), {
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    timeout: 5000,
  });
  return true;
}

/**
 * Dispatches instant emergency emails (and SMS when Twilio env vars are configured)
 * to all saved safetyContacts and optionally ADMIN_EMAIL.
 */
async function notifyEmergencyContacts({ user, driver, ride, location }) {
  const contacts = Array.isArray(user?.safetyContacts) ? user.safetyContacts : [];
  const mapsUrl = location?.mapsUrl || "";
  const riderName = user?.name || "MetroSetu Commuter";
  const riderPhone = user?.phone || "N/A";
  const driverName = driver?.name || "Assigned Driver";
  const driverPhone = driver?.phone || "N/A";
  const vehicle = ride?.vehicleType || "Auto/Cab";
  const pickup = ride?.pickupAddress || "Pickup";
  const drop = ride?.dropAddress || "Drop";

  const plainText = [
    `URGENT SOS ALERT from ${riderName} (${riderPhone}) via MetroSetu!`,
    mapsUrl ? `Live Location: ${mapsUrl}` : "",
    `Ride: ${vehicle} | ${pickup} -> ${drop}`,
    `Driver: ${driverName} (${driverPhone})`,
    `Triggered at: ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}`,
  ]
    .filter(Boolean)
    .join("\n");

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;border:2px solid #dc2626;border-radius:12px;padding:20px;">
      <h2 style="color:#dc2626;margin-top:0;">URGENT: MetroSetu Emergency SOS Alert</h2>
      <p><strong>${riderName}</strong> (${riderPhone}) has triggered an emergency SOS alert during an active ride.</p>
      ${
        mapsUrl
          ? `<p style="margin:16px 0;"><a href="${mapsUrl}" style="background:#dc2626;color:#ffffff;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:bold;display:inline-block;">View Live GPS Location on Google Maps</a></p>`
          : ""
      }
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        <tr><td style="padding:6px 0;color:#64748b;">Vehicle</td><td style="padding:6px 0;"><strong>${vehicle}</strong></td></tr>
        <tr><td style="padding:6px 0;color:#64748b;">Driver</td><td style="padding:6px 0;"><strong>${driverName}</strong> (${driverPhone})</td></tr>
        <tr><td style="padding:6px 0;color:#64748b;">Pickup</td><td style="padding:6px 0;">${pickup}</td></tr>
        <tr><td style="padding:6px 0;color:#64748b;">Drop</td><td style="padding:6px 0;">${drop}</td></tr>
      </table>
    </div>
  `;

  const transporter = buildTransporter();
  const fromEmail = process.env.EMAIL_FROM || process.env.SMTP_USER || process.env.EMAIL_USER || "alerts@metrosetu.app";

  const results = await Promise.all(
    contacts.map(async (c) => {
      let emailSent = false;
      let smsSent = false;
      const notes = [];

      if (c.email && (process.env.BREVO_API_KEY || process.env.RESEND_API_KEY || transporter)) {
        try {
          const mode = await sendEmail({
            toEmail: c.email,
            toName: c.name,
            fromEmail,
            subject: `URGENT SOS: ${riderName} needs help (MetroSetu)`,
            text: plainText,
            html,
            transporter,
          });
          emailSent = true;
          notes.push(mode || "email_sent");
        } catch (err) {
          notes.push(`email_failed:${err.response?.data?.message || err.message}`);
        }
      } else if (c.email) {
        notes.push("email_logged_not_configured");
      }

      if (c.phone) {
        try {
          smsSent = await sendTwilioSMS(c.phone, plainText);
          if (smsSent) notes.push("sms_sent");
        } catch (err) {
          notes.push(`sms_failed:${err.message}`);
        }
      }

      return {
        name: c.name,
        email: c.email || "",
        phone: c.phone || "",
        emailSent,
        smsSent,
        status: notes.join(", ") || "recorded",
      };
    })
  );

  // Also email admin if configured
  if (process.env.ADMIN_EMAIL && (process.env.BREVO_API_KEY || process.env.RESEND_API_KEY || transporter)) {
    try {
      await sendEmail({
        toEmail: process.env.ADMIN_EMAIL,
        toName: "MetroSetu Admin",
        fromEmail,
        subject: `ADMIN SOS ALERT: ${riderName}`,
        text: plainText,
        html,
        transporter,
      });
    } catch (err) {
      console.warn("Admin SOS email failed:", err.response?.data?.message || err.message);
    }
  }

  console.warn("[SOS EMERGENCY DISPATCH]", { riderName, mapsUrl, contactsCount: contacts.length, results });

  return { results, plainText };
}

module.exports = { notifyEmergencyContacts };
