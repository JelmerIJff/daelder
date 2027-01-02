import packageJson from '../../package.json';

/**
 * The version of this installation, from package.json and nowhere else. For code on the server only: a client component
 * gets it as a prop, so that package.json never goes to the browser.
 */
export const VERSION: string = packageJson.version;
