import { NextResponse } from "next/server";
import { paymentConfig } from "@/lib/stripe";

export const dynamic = "force-dynamic";

// Which payment methods checkout should offer (+ the publishable key).
export async function GET() {
  return NextResponse.json(paymentConfig());
}
