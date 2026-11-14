import apiClient, { apiFetch } from './apiClient';
import { createUserService } from './adminUsersContract';

// Real API only. Admin requests use dedicated paginated/least-privilege routes.
const userService = createUserService(apiClient, apiFetch);

export default userService;
