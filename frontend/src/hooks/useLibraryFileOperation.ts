import { useQuery } from "@tanstack/react-query";
import { parseResponse } from "hono/client";
import { queryClient } from "../queryClient.ts";
import { libraryFilesClient } from "../utils/api/clients/libraryFiles.ts";

export const ACTIVE_LIBRARY_FILE_STATUSES = new Set(["planning", "running"]);
const POLLING_STATUSES = new Set<string | undefined>(["planning", "running"]);

export const libraryFilesQueryKey = ["library-files"];

export function useLibraryFiles({ enabled = true } = {}) {
  return useQuery({
    queryKey: libraryFilesQueryKey,
    queryFn: () => parseResponse(libraryFilesClient.files.$get()),
    enabled,
    staleTime: 0,
  });
}

export function useLibraryFileOperation(operationId: number | null | undefined) {
  return useQuery({
    queryKey: [...libraryFilesQueryKey, "operation", operationId],
    queryFn: () => {
      if (operationId == null) throw new Error("Missing library file operation id");
      return parseResponse(
        libraryFilesClient.files.operations[":id"].$get({
          param: { id: encodeURIComponent(operationId) },
        }),
      ).then((result) => result.operation);
    },
    enabled: operationId != null,
    staleTime: 0,
    refetchInterval: (query) => (POLLING_STATUSES.has(query.state.data?.status) ? 1000 : false),
  });
}

type FileOperation = NonNullable<ReturnType<typeof useLibraryFileOperation>["data"]>;

// The operation with its live progress.
export const useLiveFileOperation = (operation: FileOperation | null | undefined) =>
  useLibraryFileOperation(operation?.id).data ?? operation ?? null;

// What a page shows beside a running operation changes when it finishes.
const whileRunning = (data: { operation: { status: string } | null } | undefined) =>
  POLLING_STATUSES.has(data?.operation?.status) ? 2000 : false;

export function useSongFixer() {
  return useQuery({
    queryKey: [...libraryFilesQueryKey, "fix"],
    queryFn: () => parseResponse(libraryFilesClient.files.fix.$get()),
    staleTime: 0,
    refetchInterval: (query) => whileRunning(query.state.data),
  });
}

export function useDuplicates() {
  return useQuery({
    queryKey: [...libraryFilesQueryKey, "duplicates"],
    queryFn: () => parseResponse(libraryFilesClient.files.duplicates.$get()),
    staleTime: 0,
    refetchInterval: (query) => whileRunning(query.state.data),
  });
}

// Read again whenever the number of removed copies changes.
export function useMergedSongs(removedCopies: number, offset: number, limit: number) {
  return useQuery({
    queryKey: [...libraryFilesQueryKey, "duplicates", "merged", removedCopies, offset, limit],
    queryFn: () =>
      parseResponse(
        libraryFilesClient.files.duplicates.merged.$get({
          query: { offset: String(offset), limit: String(limit) },
        }),
      ),
    staleTime: 0,
    placeholderData: (previous) => previous,
  });
}

export function useLowBitrateFiles(minimum: number, offset: number, limit: number) {
  return useQuery({
    queryKey: [...libraryFilesQueryKey, "low-bitrate", minimum, offset, limit],
    queryFn: () =>
      parseResponse(
        libraryFilesClient.files["low-bitrate"].$get({
          query: { minimum: String(minimum), offset: String(offset), limit: String(limit) },
        }),
      ),
    staleTime: 0,
    placeholderData: (previous, query) => (query?.queryKey[2] === minimum ? previous : undefined),
  });
}

export function useReadOnlyFolders() {
  return useQuery({
    queryKey: [...libraryFilesQueryKey, "read-only-folders"],
    queryFn: () => parseResponse(libraryFilesClient.files["read-only-folders"].$get()),
    staleTime: 0,
    refetchInterval: (query) => (query.state.data?.scanning ? 2000 : false),
  });
}

export function refreshLibraryFiles() {
  return queryClient.invalidateQueries({ queryKey: libraryFilesQueryKey });
}
