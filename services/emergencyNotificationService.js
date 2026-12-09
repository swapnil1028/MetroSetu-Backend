const nodemailer = require("nodemailer");
const axios = require("axios");

function buildTransporter() {
  const user = process.env.SMTP_USER || process.env.EMAIL_USER;
  const pass = process.env.SMTP_PASS || process.env.EMAIL_PASS;
  if (!user || !pass) return null;

  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);

  if (host) {
    return nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
    });
  }

  return nodemailer.createTransport({
    service: "gmail",
    auth: { user, pass },
  });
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
  const fromEmail = process.env.SMTP_USER || process.env.EMAIL_USER || "alerts@metrosetu.app";

  const results = await Promise.all(
    contacts.map(async (c) => {
      let emailSent = false;
      let smsSent = false;
      const notes = [];

      if (c.email && transporter) {
        try {
          await transporter.sendMail({
            from: `"MetroSetu SOS" <${fromEmail}>`,
            to: c.email,
            subject: `URGENT SOS: ${riderName} needs help (MetroSetu)`,
            text: plainText,
            html,
          });
          emailSent = true;
          notes.push("email_sent");
        } catch (err) {
          notes.push(`email_failed:${err.message}`);
        }
      } else if (c.email) {
        notes.push("email_logged_smtp_not_configured");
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

  // Also email admin if SMTP is configured and ADMIN_EMAIL is provided
  if (transporter && process.env.ADMIN_EMAIL) {
    try {
      await transporter.sendMail({
        from: `"MetroSetu SOS" <${fromEmail}>`,
        to: process.env.ADMIN_EMAIL,
        subject: `ADMIN SOS ALERT: ${riderName}`,
        text: plainText,
        html,
      });
    } catch (err) {
      console.warn("Admin SOS email failed:", err.message);
    }
  }

  console.warn("[SOS EMERGENCY DISPATCH]", { riderName, mapsUrl, contactsCount: contacts.length, results });

  return { results, plainText };
}

module.exports = { notifyEmergencyContacts };
