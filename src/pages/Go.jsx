import { Navigate, useSearchParams } from "react-router-dom";
import { RESTROOM } from "./Maps";

// The QR code / captive-portal landing page: straight into directions to the
// first-floor restroom (or ?to=<room number>).
export default function Go() {
    const [params] = useSearchParams();
    const to = params.get("to") || RESTROOM;
    return <Navigate to={`/maps?room=${encodeURIComponent(to)}&go`} replace />;
}
