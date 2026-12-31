import { NextResponse } from "next/server";
import { getAuthContext, type AuthContext } from "@/lib/auth/require-session";
import { databaseReady } from "@/lib/db/postgres";
import { loadPlatformSmtpConfig } from "@/lib/email/platform-config";
import { sendSmtpMail } from "@/lib/email/smtp";

export const runtime = "nodejs";

export async function POST(request: Request) {
  if (!databaseReady()) return NextResponse.json({ success: false, message: "DATABASE_URL is not configured." }, { status: 503 });
  let auth: AuthContext | null;
  try {
    auth = await getAuthContext();
  } catch (error) {
    console.error("Could not authorize platform email test request.", error);
    return NextResponse.json({ success: false, message: "The server could not verify your admin session. Check the database connection and try again." }, { status: 503 });
  }
  if (!auth) return NextResponse.json({ success: false, message: "Not signed in." }, { status: 401 });
  if (!auth.bundle.user.is_super_admin) return NextResponse.json({ success: false, message: "Only a platform super admin can test platform email." }, { status: 403 });

  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return NextResponse.json({ success: false, message: "Request body must be a JSON object." }, { status: 400 });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ success: false, message: "Request body must be valid JSON." }, { status: 400 });
  }

  const recipient = typeof body.recipient === "string" ? body.recipient.trim().toLowerCase() : "";
  if (!recipient || recipient.length > 320 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    return NextResponse.json({ success: false, message: "Enter a valid test recipient email address." }, { status: 400 });
  }

  try {
    const config = await loadPlatformSmtpConfig();
    if (!config) return NextResponse.json({ success: false, message: "Save platform email settings before sending a test email." }, { status: 400 });
    await sendSmtpMail(config, {
      from: { name: "Kore Bench", address: config.fromAddress },
      to: recipient,
      subject: "Kore Bench platform email configuration test",
      text: "This is a test email from the Kore Bench platform. The SMTP settings are working.",
    });
    return NextResponse.json({ success: true, message: `Test email sent to ${recipient}.` });
  } catch (error) {
    const errorInfo = typeof error === "object" && error !== null ? error : {};
    const code = "code" in errorInfo && typeof errorInfo.code === "string" ? errorInfo.code : "unknown";
    const responseCode = "responseCode" in errorInfo && typeof errorInfo.responseCode === "number"
      ? `, SMTP ${errorInfo.responseCode}`
      : "";
    const detail = "message" in errorInfo && typeof errorInfo.message === "string"
      ? errorInfo.message.replace(/[\r\n]+/g, " ").slice(0, 300)
      : "Unknown SMTP error.";
    console.error("Platform SMTP test email failed.", error);
    return NextResponse.json({
      success: false,
      message: `SMTP test failed (${code}${responseCode}): ${detail}`,
    }, { status: 502 });
  }
}
