/**
 * Kids pre-registration
 * POST /api/embed/kids-preregister
 *
 * The reply is the same for new and existing families, so the form can't be
 * used to find out whether a phone number or email is in Ministry Platform.
 */
import { NextRequest, NextResponse } from "next/server";
import {
  requireWidgetAuth, getCorsHeaders, resolveRequestOrigin, buildOptionsResponse, buildFallbackCorsHeaders,
} from "@/lib/embed/auth";
import { verifyRecaptchaToken } from "@/lib/embed/recaptcha";
import { KidsPreregisterService, preregisterSchema } from "@/services/kidsPreregisterService";

export async function POST(req: NextRequest) {
  const origin = resolveRequestOrigin(req);
  const fail = (status: number, error: string) =>
    NextResponse.json({ error }, { status, headers: buildFallbackCorsHeaders(origin) });

  try {
    await requireWidgetAuth(req, { widget: "kids-preregister" });
  } catch {
    return fail(403, "Not allowed");
  }

  // verifyRecaptchaToken passes everyone when no key is set, so stop here instead
  if (!process.env.RECAPTCHA_SECRET_KEY && process.env.NODE_ENV === "production") {
    console.error("Kids pre-registration is off: RECAPTCHA_SECRET_KEY is not set");
    return fail(503, "Not available");
  }

  const parsed = preregisterSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return fail(400, "Please check the form and try again");
  const data = parsed.data;
  const ok = () => NextResponse.json({ ok: true }, { headers: getCorsHeaders(origin) });

  if (data.website) return ok(); // spam trap was filled in
  if (!(await verifyRecaptchaToken(data.recaptchaToken || "")).success) return fail(400, "Please try again");

  try {
    const service = new KidsPreregisterService();
    if (!service.isCampusLive(data.congregationId)) return fail(400, "This campus is not available yet");
    await service.register(data);
    return ok();
  } catch (error) {
    console.error("Kids pre-registration failed:", error);
    return fail(502, "Something went wrong");
  }
}

export async function OPTIONS(req: NextRequest) {
  return buildOptionsResponse(req);
}
