import { useEffect, useRef } from "react";

// Closes a dropdown when focus or a click lands outside the returned ref.
// focusin also covers focus that left through the edge of the page and came back elsewhere.
export const useDismiss = (close) => {
  const ref = useRef(null);
  useEffect(() => {
    const onOutside = (e) => { if (ref.current && !ref.current.contains(e.target)) close(); };
    document.addEventListener("mousedown", onOutside);
    document.addEventListener("focusin", onOutside);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      document.removeEventListener("focusin", onOutside);
    };
  }, [close]);
  return ref;
};
