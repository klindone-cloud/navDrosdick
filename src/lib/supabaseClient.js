import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

// null when the keys aren't set (e.g. a build for the offline Pi): the map then
// uses the bundled snapshot in public/data/building.json instead of crashing.
export const supabase = supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

if (!supabase) {
    console.warn('Supabase keys not set (VITE_SUPABASE_URL / VITE_SUPABASE_PUBLISHABLE_KEY); using bundled map data.');
}
