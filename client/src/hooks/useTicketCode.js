import { useEffect, useState } from "react";
import api from "../api/axios";

// Fetches the server-signed QR code for a booking
export default function useTicketCode(bookingId) {
  const [code, setCode] = useState("");

  useEffect(() => {
    if (!bookingId) return;
    let cancelled = false;
    api
      .get(`/bookings/${bookingId}/ticket-code`)
      .then((res) => {
        if (!cancelled) setCode(res.data.code);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [bookingId]);

  return code;
}