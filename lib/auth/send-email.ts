/**
 * Email sending abstraction — supports AWS SES and Resend.
 * Provider selected via EMAIL_PROVIDER env var in config/app.ts.
 */
import { appConfig } from "@/config/app";

interface EmailParams {
  to: string;
  subject: string;
  html: string;
}

export async function sendEmail(params: EmailParams): Promise<boolean> {
  if (appConfig.email.provider === "resend") {
    return sendViaResend(params);
  }
  return sendViaSes(params);
}

async function sendViaSes({ to, subject, html }: EmailParams): Promise<boolean> {
  const { awsSesAccessKeyId, awsSesSecretAccessKey, awsSesRegion, fromAddress, fromName } = appConfig.email;

  if (!awsSesAccessKeyId || !awsSesSecretAccessKey) {
    console.error("[email] AWS SES credentials not set");
    return false;
  }

  try {
    const { SESv2Client, SendEmailCommand } = await import("@aws-sdk/client-sesv2");
    const client = new SESv2Client({
      region: awsSesRegion,
      credentials: { accessKeyId: awsSesAccessKeyId, secretAccessKey: awsSesSecretAccessKey },
    });

    await client.send(
      new SendEmailCommand({
        FromEmailAddress: `${fromName} <${fromAddress}>`,
        Destination: { ToAddresses: [to] },
        Content: {
          Simple: {
            Subject: { Data: subject },
            Body: { Html: { Data: html } },
          },
        },
      })
    );

    return true;
  } catch (e) {
    console.error("[email] SES send failed:", e);
    return false;
  }
}

async function sendViaResend({ to, subject, html }: EmailParams): Promise<boolean> {
  const { resendApiKey, fromAddress, fromName } = appConfig.email;

  if (!resendApiKey) {
    console.error("[email] Resend API key not set");
    return false;
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${resendApiKey}`,
      },
      body: JSON.stringify({
        from: `${fromName} <${fromAddress}>`,
        to: [to],
        subject,
        html,
      }),
    });

    if (!res.ok) {
      const body = await res.text();
      console.error("[email] Resend send failed:", res.status, body);
      return false;
    }

    return true;
  } catch (e) {
    console.error("[email] Resend send failed:", e);
    return false;
  }
}
