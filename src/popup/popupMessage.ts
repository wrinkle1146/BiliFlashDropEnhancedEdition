import { showMessage } from "../render/MessageNotice";

export interface PopupMessageApi {
    info: (content: unknown) => void;
    success: (content: unknown) => void;
    error: (content: unknown) => void;
    warning: (content: unknown) => void;
}

export const popupMessageApi: PopupMessageApi = {
    info: (content) => {
        showMessage(String(content), "info");
    },
    success: (content) => {
        showMessage(String(content), "success");
    },
    error: (content) => {
        showMessage(String(content), "error");
    },
    warning: (content) => {
        showMessage(String(content), "warning");
    },
};
