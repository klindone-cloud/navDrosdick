import { useEffect, useState } from "react";
import { loadBuilding } from "./building";
import { loadRouteGraph } from "./routing";

export function useBuilding() {
    const [state, setState] = useState({ data: null, error: null });
    useEffect(() => {
        let cancelled = false;
        loadBuilding()
            .then((data) => !cancelled && setState({ data, error: null }))
            .catch((err) => !cancelled && setState({ data: null, error: err.message ?? String(err) }));
        return () => { cancelled = true; };
    }, []);
    return state;
}

export function useRouteGraph(level) {
    const [graph, setGraph] = useState(null);
    useEffect(() => {
        let cancelled = false;
        setGraph(null);
        if (level === null || level === undefined) return;
        loadRouteGraph(level).then((g) => !cancelled && setGraph(g));
        return () => { cancelled = true; };
    }, [level]);
    return graph;
}
