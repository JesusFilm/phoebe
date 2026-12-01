export type VerbIo = {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
};
