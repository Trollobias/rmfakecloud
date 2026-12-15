import { useState, useEffect } from "react";
import constants from "../common/constants";
import apiService from "../services/api.service";

const useFetch = (url, options) => {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    const init = async () => {
      try {
        setLoading(true);
        const response = await fetch(`${constants.ROOT_URL}/${url}`, {
          method: "GET",
          credentials: "include",
          headers: apiService.authHeaders(),
        });

        if (!active) return;

        if (response.ok) {
          const json = await response.json();
          setData(json);
          setError(null);
        } else if (response.status === 401) {
          apiService.clearSession();
          setError({ status: 401, statusText: "Authentication required" });
        } else {
          setError({ status: response.status, statusText: response.statusText });
        }
      } catch (e) {
        if (active) {
          setError({ status: 0, statusText: e?.message || "Network error" });
        }
      } finally {
        if (active) setLoading(false);
      }
    };

    init();
    return () => {
      active = false;
    };
  }, [url, options]);

  return { data, error, loading };
};

export default useFetch;
