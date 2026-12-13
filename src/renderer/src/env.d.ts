/// <reference types="vite/client" />
import type { InterviewLabApi } from '../../shared/types';

declare global {
  interface Window {
    api: InterviewLabApi;
  }
}
