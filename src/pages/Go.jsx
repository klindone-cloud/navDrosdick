import { Navigate, useSearchParams } from "react-router-dom";

// QR code / captive portal landing: straight into the demo directions
export default function Go() {
    const [params] = useSearchParams();
    const to = params.get("to");
    return <Navigate to={`/demo?go${to ? `&to=${encodeURIComponent(to)}` : ""}`} replace />;
}
