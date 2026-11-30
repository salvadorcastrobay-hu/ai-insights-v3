"use client";

import { useEffect } from "react";

/**
 * Último recurso: atrapa errores del root layout (providers, auth, i18n).
 * Reemplaza al layout, por eso define su propio <html>/<body>.
 */
export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    // eslint-disable-next-line no-console
    console.error("[global] runtime error:", error);
  }, [error]);

  return (
    <html lang="es">
      <body style={{ fontFamily: "sans-serif", padding: 24 }}>
        <h1 style={{ fontSize: 18 }}>Algo falló al cargar la aplicación</h1>
        <p style={{ fontSize: 13 }}>Detalle: {error.message}</p>
        {error.digest ? <p style={{ fontSize: 12 }}>digest: {error.digest}</p> : null}
        <button type="button" onClick={reset} style={{ marginTop: 8, padding: "4px 12px" }}>
          Reintentar
        </button>
      </body>
    </html>
  );
}
